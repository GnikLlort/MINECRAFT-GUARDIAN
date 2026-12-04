import {
  createLockdownSnapshot,
  getActiveLockdown,
  updateLockdownSnapshot,
  writeAuditLog,
  type Database,
  type LockdownSnapshotRow,
  type ManagedOverwrite,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import { DISCORD_CHANNEL_TYPE, type DiscordGateway, type Logger } from "@guardian/shared";
import type { LockdownConfig } from "./config.js";

export interface LockdownActivation {
  applied: number;
  failed: number;
  /** True when a lockdown was already active and nothing changed. */
  alreadyActive: boolean;
  snapshot: LockdownSnapshotRow;
}

export interface LockdownRelease {
  restored: number;
  failed: number;
  released: boolean;
  snapshot: LockdownSnapshotRow | null;
}

const MANAGED_CHANNEL_TYPES = new Set<number>([
  DISCORD_CHANNEL_TYPE.GUILD_TEXT,
  DISCORD_CHANNEL_TYPE.GUILD_ANNOUNCEMENT,
  DISCORD_CHANNEL_TYPE.GUILD_FORUM,
]);

/**
 * Permission names the lockdown manages. The previous state of exactly these
 * names is captured and restored; other permissions on the overwrite are left
 * untouched, so a restore never drops unrelated settings.
 */
const MANAGED_PERMISSIONS = [
  "ViewChannel",
  "SendMessages",
  "AddReactions",
  "AttachFiles",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
] as const;

const DENY_MEMBER = [
  "SendMessages",
  "AddReactions",
  "AttachFiles",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
];
const DENY_MEMBER_WITH_VIEW = ["ViewChannel", ...DENY_MEMBER];
const ALLOW_STAFF = [
  "ViewChannel",
  "SendMessages",
  "AttachFiles",
  "AddReactions",
  "SendMessagesInThreads",
  "CreatePublicThreads",
  "CreatePrivateThreads",
];

interface TargetPlan {
  targetId: string;
  targetType: "role" | "member";
  targetLabel: string;
  applied: { allow: string[]; deny: string[] };
  previous: { exists: boolean; allow: string[]; deny: string[] };
}

function snapshotTarget(
  targetId: string,
  targetType: "role" | "member",
  targetLabel: string,
  applied: { allow: string[]; deny: string[] },
  current: { allow: string[]; deny: string[] } | null,
): TargetPlan {
  const pick = (names: readonly string[], source: string[]): string[] =>
    names.filter((name) => source.includes(name));
  return {
    targetId,
    targetType,
    targetLabel,
    applied,
    previous: current
      ? {
          exists: true,
          allow: pick(MANAGED_PERMISSIONS, current.allow),
          deny: pick(MANAGED_PERMISSIONS, current.deny),
        }
      : { exists: false, allow: [], deny: [] },
  };
}

function mergeOverwrite(
  current: { allow: string[]; deny: string[] } | null,
  applied: { allow: string[]; deny: string[] },
): { allow: string[]; deny: string[] } {
  const keep = (names: readonly string[], source: string[]): string[] =>
    source.filter((name) => !names.includes(name));
  const baseAllow = keep(MANAGED_PERMISSIONS, current?.allow ?? []);
  const baseDeny = keep(MANAGED_PERMISSIONS, current?.deny ?? []);
  // A permission cannot be both allowed and denied; the applied deny wins.
  const allow = [...new Set([...baseAllow, ...applied.allow])].filter((name) => !applied.deny.includes(name));
  const deny = [...new Set([...baseDeny, ...applied.deny])];
  return { allow, deny };
}

export interface LockdownActivation {
  applied: number;
  failed: number;
  /** True when a lockdown was already active and nothing changed. */
  alreadyActive: boolean;
  snapshot: LockdownSnapshotRow;
}

export interface LockdownRelease {
  restored: number;
  failed: number;
  released: boolean;
  snapshot: LockdownSnapshotRow | null;
}

/**
 * Channel lockdown with snapshot/restore.
 *
 * On activation, for every managed channel and target the bot:
 *   1. reads the current overwrite,
 *   2. records the previous value of the managed permission names in the
 *      snapshot (before anything is changed),
 *   3. writes the merged overwrite.
 *
 * On release it restores the recorded values. Targets that had no overwrite
 * before the lockdown have their managed names removed, and the overwrite is
 * deleted when nothing else remains.
 *
 * Activation is idempotent: a second call while a lockdown is active returns
 * the existing snapshot without touching Discord.
 */
export class LockdownService {
  constructor(
    private readonly db: Database,
    private readonly discord: DiscordGateway,
    private readonly logger: Logger,
    /** Resolves the destination of the lockdown notifications. */
    private readonly dispatcher: NotificationDispatcher,
  ) {}

  async getActive(guildId: string): Promise<LockdownSnapshotRow | null> {
    return getActiveLockdown(this.db, guildId);
  }

  async activate(input: {
    guildId: string;
    reason: string;
    actorId: string;
    config: LockdownConfig;
    raidIncidentId?: string | null;
    /** Role held by members who have not completed verification. */
    unverifiedRoleId?: string | null;
  }): Promise<LockdownActivation> {
    const existing = await getActiveLockdown(this.db, input.guildId);
    if (existing) {
      return { applied: 0, failed: 0, alreadyActive: true, snapshot: existing };
    }

    const channels = (await this.discord.getChannels()).filter((channel) =>
      MANAGED_CHANNEL_TYPES.has(channel.type),
    );
    const managed =
      input.config.managedChannelIds.length === 0
        ? channels
        : channels.filter((channel) => input.config.managedChannelIds.includes(channel.id));

    // Targets that lose access.
    const targets: { id: string; label: string; deny: string[] }[] = [
      {
        id: input.guildId,
        label: "@everyone",
        deny: input.config.readOnlyForAll ? DENY_MEMBER : DENY_MEMBER_WITH_VIEW,
      },
    ];
    if (input.config.restrictUnverified && input.unverifiedRoleId) {
      targets.push({ id: input.unverifiedRoleId, label: "New Member role", deny: DENY_MEMBER_WITH_VIEW });
    }

    // 1. Capture current state for every channel/target before mutating anything.
    const overwrites: ManagedOverwrite[] = [];
    const currentState = new Map<string, { allow: string[]; deny: string[] } | null>();
    for (const channel of managed) {
      const channelOverwrites = await this.discord.getChannelOverwrites(channel.id);
      const byId = new Map(channelOverwrites.map((overwrite) => [overwrite.id, overwrite] as const));
      const push = (
        targetId: string,
        targetType: "role" | "member",
        label: string,
        applied: { allow: string[]; deny: string[] },
      ) => {
        const current = byId.get(targetId) ?? null;
        currentState.set(
          `${channel.id}:${targetId}`,
          current ? { allow: current.allow, deny: current.deny } : null,
        );
        const plan = snapshotTarget(targetId, targetType, label, applied, current);
        overwrites.push({
          ...plan,
          channelId: channel.id,
          channelName: channel.name,
          appliedAt: new Date().toISOString(),
        });
      };

      for (const target of targets) push(target.id, "role", target.label, { allow: [], deny: target.deny });
      for (const roleId of input.config.exemptRoleIds) {
        push(roleId, "role", `Exempt role ${roleId}`, { allow: ALLOW_STAFF, deny: [] });
      }
    }

    // 2. Persist the snapshot. The partial unique index guarantees one active
    //    lockdown per guild, so concurrent activations cannot both proceed.
    const snapshot = await createLockdownSnapshot(this.db, {
      guildId: input.guildId,
      reason: input.reason,
      triggeredBy: input.actorId,
      raidIncidentId: input.raidIncidentId ?? null,
      overwrites,
    });
    if (!snapshot) {
      const current = await getActiveLockdown(this.db, input.guildId);
      if (!current) throw new Error("lockdown snapshot was not created and no active lockdown exists");
      return { applied: 0, failed: 0, alreadyActive: true, snapshot: current };
    }

    // 3. Apply.
    let applied = 0;
    let failed = 0;
    for (const overwrite of snapshot.overwrites) {
      const key = `${overwrite.channelId}:${overwrite.targetId}`;
      try {
        const merged = mergeOverwrite(currentState.get(key) ?? null, overwrite.applied);
        await this.discord.setChannelOverwrite(
          overwrite.channelId,
          overwrite.targetId,
          overwrite.targetType,
          merged,
          `Guardian lockdown: ${input.reason}`.slice(0, 512),
        );
        applied += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(
          { err: error, channelId: overwrite.channelId, targetId: overwrite.targetId },
          "lockdown overwrite failed",
        );
      }
    }

    const row =
      (await updateLockdownSnapshot(this.db, snapshot.id, { overwrites: snapshot.overwrites })) ?? snapshot;

    await writeAuditLog(this.db, {
      actorId: input.actorId,
      actorType: "discord_user",
      action: "security.lockdown.activated",
      targetType: "guild",
      targetId: input.guildId,
      result: failed > 0 ? "failure" : "success",
      metadata: { reason: input.reason, applied, failed, channels: managed.length },
    });

    await this.dispatcher
      .dispatch({
        category: "security.lockdown",
        kind: "security.lockdown",
        dedupeKey: `lockdown:${snapshot.id}`,
        subject: "Lockdown activated",
        // The lockdown alert channel is the legacy destination; the dashboard
        // route for the category takes precedence over it.
        fallbackChannelId: input.config.alertChannelId ?? null,
        payload: {
          embeds: [
            buildEmbed({
              title: "Lockdown activated",
              description: input.reason,
              color: EMBED_COLORS.critical,
              fields: [
                { name: "Channels", value: String(managed.length), inline: true },
                {
                  name: "Triggered by",
                  value: input.actorId.startsWith("system:") ? input.actorId : `<@${input.actorId}>`,
                  inline: true,
                },
                {
                  name: "Result",
                  value: failed > 0 ? `${applied} applied, ${failed} failed` : `${applied} applied`,
                  inline: true,
                },
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) =>
        this.logger.error({ err: error, snapshotId: snapshot.id }, "lockdown notification failed"),
      );

    return { applied, failed, alreadyActive: false, snapshot: row };
  }

  /** Restores pre-lockdown permissions and closes the snapshot. */
  async release(input: { guildId: string; actorId: string; reason: string }): Promise<LockdownRelease> {
    const snapshot = await getActiveLockdown(this.db, input.guildId);
    if (!snapshot) return { restored: 0, failed: 0, released: false, snapshot: null };

    let restored = 0;
    let failed = 0;
    for (const overwrite of snapshot.overwrites) {
      try {
        const current = await this.discord.getChannelOverwrites(overwrite.channelId);
        const existing = current.find((entry) => entry.id === overwrite.targetId) ?? null;
        if (!existing) {
          // Someone removed the overwrite while the lockdown was active.
          restored += 1;
          continue;
        }
        const keep = (names: readonly string[], source: string[]): string[] =>
          source.filter((name) => !names.includes(name));
        const allow = [
          ...new Set([...keep(MANAGED_PERMISSIONS, existing.allow), ...overwrite.previous.allow]),
        ];
        const deny = [
          ...new Set([...keep(MANAGED_PERMISSIONS, existing.deny), ...overwrite.previous.deny]),
        ].filter((name) => !overwrite.previous.allow.includes(name));

        if (allow.length === 0 && deny.length === 0) {
          await this.discord.deleteChannelOverwrite(
            overwrite.channelId,
            overwrite.targetId,
            `Guardian lockdown released: ${input.reason}`.slice(0, 512),
          );
        } else {
          await this.discord.setChannelOverwrite(
            overwrite.channelId,
            overwrite.targetId,
            overwrite.targetType,
            { allow, deny },
            `Guardian lockdown released: ${input.reason}`.slice(0, 512),
          );
        }
        restored += 1;
      } catch (error) {
        failed += 1;
        this.logger.error(
          { err: error, channelId: overwrite.channelId, targetId: overwrite.targetId },
          "lockdown restore failed",
        );
      }
    }
    const row = await updateLockdownSnapshot(this.db, snapshot.id, {
      status: failed > 0 ? "active" : "released",
      releasedBy: failed > 0 ? null : input.actorId,
      releasedAt: failed > 0 ? null : new Date(),
    });

    await writeAuditLog(this.db, {
      actorId: input.actorId,
      actorType: "discord_user",
      action: "security.lockdown.released",
      targetType: "guild",
      targetId: input.guildId,
      result: failed > 0 ? "failure" : "success",
      metadata: { reason: input.reason, restored, failed },
    });

    if (failed > 0) throw new LockdownRestoreError(failed, row);
    await this.dispatcher
      .dispatch({
        category: "security.lockdown_restored",
        kind: "security.lockdown_restored",
        dedupeKey: `lockdown-restored:${snapshot.id}`,
        subject: "Lockdown released",
        fallbackChannelId: null,
        payload: {
          embeds: [
            buildEmbed({
              title: "Lockdown released",
              description: input.reason,
              color: EMBED_COLORS.success,
              fields: [
                { name: "Restored", value: String(restored), inline: true },
                {
                  name: "Released by",
                  value: input.actorId.startsWith("system:") ? input.actorId : `<@${input.actorId}>`,
                  inline: true,
                },
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) =>
        this.logger.error({ err: error, snapshotId: snapshot.id }, "lockdown notification failed"),
      );
    return { restored, failed, released: true, snapshot: row };
  }
}

/** Thrown when some overwrites could not be restored; the lockdown stays active. */
export class LockdownRestoreError extends Error {
  constructor(
    readonly failed: number,
    readonly snapshot: LockdownSnapshotRow | null,
  ) {
    super(`Failed to restore ${failed} channel permission overwrite(s); lockdown remains active`);
    this.name = "LockdownRestoreError";
  }
}
