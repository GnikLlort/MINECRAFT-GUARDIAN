import {
  createRaidIncident,
  getActiveRaidIncident,
  getTicketByChannel,
  updateRaidIncident,
  type RaidIncidentRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import type { DetectorResult, RaidLevel } from "@guardian/security";
import type { BotContext } from "./context.js";

/* -------------------------------------------------------------------------- */
/* Normalised gateway events                                                   */
/* -------------------------------------------------------------------------- */

export interface MemberJoinEvent {
  userId: string;
  username: string;
  globalName: string | null;
  avatarUrl: string | null;
  hasCustomAvatar: boolean;
  accountCreatedAt: Date;
  joinedAt: Date;
  isBot: boolean;
}

export interface GuildMessageEvent {
  messageId: string;
  channelId: string;
  authorId: string;
  authorIsBot: boolean;
  content: string;
  attachments: { name: string; url: string }[];
  roleIds: string[];
}

export interface MemberRemoveEvent {
  userId: string;
  /** Set when the audit log shows the member was kicked rather than leaving. */
  kicked: boolean;
}

export interface MemberBanEvent {
  userId: string;
}

export interface MemberJoinOutcome {
  raid: RaidLevel;
  verification: string;
}

export interface MessageOutcome {
  deleted: boolean;
  violations: string[];
  levelUp: number | null;
}

export interface EventHandlers {
  memberJoin(event: MemberJoinEvent): Promise<MemberJoinOutcome>;
  message(event: GuildMessageEvent): Promise<MessageOutcome>;
  memberRemove(event: MemberRemoveEvent): Promise<RaidLevel>;
  memberBan(event: MemberBanEvent): Promise<RaidLevel>;
}

const RAID_TITLES: Record<string, string> = {
  join_flood: "Join flood detected",
  mass_leave: "Mass leave detected",
  mass_ban: "Mass ban detected",
  mass_kick: "Mass kick detected",
};

const SEVERITY_RANK: Record<RaidIncidentRow["severity"], number> = { low: 0, medium: 1, high: 2, critical: 3 };

function subjectIdsOf(metrics: Record<string, unknown>): string[] {
  const value = metrics.subjectIds;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Records a non-empty detector result as a raid incident.
 *
 * A running incident is extended instead of duplicated, and an alert is sent
 * at most once per cooldown window. Automatic lockdown is opt-in and uses the
 * same snapshot/restore path as a manual lockdown.
 */
async function recordRaid(
  ctx: BotContext,
  type: RaidIncidentRow["type"],
  result: DetectorResult,
): Promise<RaidIncidentRow | null> {
  if (result.level === "none") return null;
  const severity: RaidIncidentRow["severity"] = result.level === "lockdown_candidate" ? "critical" : "medium";
  const existing = await getActiveRaidIncident(ctx.db, type);
  let incident: RaidIncidentRow | null;
  if (existing) {
    const subjectIds = [...new Set([...subjectIdsOf(existing.metrics), ...result.subjectIds])].slice(0, 500);
    incident = await updateRaidIncident(ctx.db, existing.id, {
      severity: SEVERITY_RANK[severity] > SEVERITY_RANK[existing.severity] ? severity : existing.severity,
      metrics: { ...existing.metrics, count: result.count, windowSeconds: result.windowSeconds, subjectIds },
    });
  } else {
    incident = await createRaidIncident(ctx.db, {
      guildId: ctx.guildId,
      type,
      severity,
      startedAt: new Date(),
      detectedBy: "system:raid",
      metrics: { count: result.count, windowSeconds: result.windowSeconds, subjectIds: result.subjectIds.slice(0, 500) },
      actionsTaken: [],
    });
  }
  if (!incident) return null;

  const config = ctx.config.raid;
  if (result.level === "lockdown_candidate" && config.autoLockdown) {
    const verification = await ctx.security.get("verification");
    const activation = await ctx.lockdown.activate({
      guildId: ctx.guildId,
      reason: `Automatic lockdown: ${result.count} events in ${result.windowSeconds}s`,
      actorId: "system:raid",
      config: ctx.config.lockdown,
      raidIncidentId: incident.id,
      unverifiedRoleId: verification.newMemberRoleId,
    });
    if (!activation.alreadyActive) {
      incident = (await updateRaidIncident(ctx.db, incident.id, {
        actionsTaken: [...incident.actionsTaken, "lockdown"],
      })) ?? incident;
    }
  }

  if (config.alertChannelId && ctx.raid.shouldAlert(type)) {
    const bucket = Math.floor(Date.now() / (Math.max(1, config.alertCooldownSeconds) * 1000));
    await ctx.notifications.send({
      kind: `raid.${type}`,
      dedupeKey: `raid:${type}:${incident.id}:${bucket}`,
      channelId: config.alertChannelId,
      payload: {
        embeds: [
          buildEmbed({
            title: RAID_TITLES[type] ?? "Raid activity detected",
            description: `${result.count} events in ${result.windowSeconds} seconds.`,
            color: result.level === "lockdown_candidate" ? EMBED_COLORS.critical : EMBED_COLORS.warning,
            fields: [
              { name: "Level", value: result.level, inline: true },
              { name: "Incident", value: incident.id, inline: true },
              { name: "Actions", value: incident.actionsTaken.join(", ") || "alert only" },
            ],
          }),
        ],
      },
    });
  }
  return incident;
}

/** Raid bookkeeping must never block the primary handler. */
async function recordRaidSafely(ctx: BotContext, type: RaidIncidentRow["type"], result: DetectorResult): Promise<void> {
  try {
    await recordRaid(ctx, type, result);
  } catch (error) {
    ctx.logger.error({ err: error, type, level: result.level }, "recording raid activity failed");
  }
}

export function createEventHandlers(ctx: BotContext): EventHandlers {
  return {
    async memberJoin(event) {
      const raid = ctx.raid.recordJoin(event.userId);
      await recordRaidSafely(ctx, "join_flood", raid);
      if (event.isBot) return { raid: raid.level, verification: "bot" };
      const outcome = await ctx.verification.handleMemberJoin({
        discordId: event.userId,
        username: event.username,
        globalName: event.globalName,
        avatarUrl: event.avatarUrl,
        hasCustomAvatar: event.hasCustomAvatar,
        accountCreatedAt: event.accountCreatedAt,
        joinedAt: event.joinedAt,
        isBot: false,
        joinedDuringJoinFlood: raid.level !== "none",
      });
      return { raid: raid.level, verification: outcome.outcome };
    },

    async message(event) {
      const none: MessageOutcome = { deleted: false, violations: [], levelUp: null };
      if (event.authorIsBot || event.authorId === ctx.botUserId) return none;

      let deleted = false;
      const violations: string[] = [];
      // Content checks need the privileged intent; without it Discord sends
      // an empty content string and the analyser would see nothing anyway.
      if (ctx.messageContentIntent && event.content.length > 0) {
        const found = ctx.analyzer.analyze({
          authorId: event.authorId,
          channelId: event.channelId,
          content: event.content,
          attachmentNames: event.attachments.map((attachment) => attachment.name),
        });
        if (found.length > 0) {
          const outcome = await ctx.automod.handleMessage(
            {
              messageId: event.messageId,
              channelId: event.channelId,
              authorId: event.authorId,
              content: event.content,
              attachmentNames: event.attachments.map((attachment) => attachment.name),
              roleIds: event.roleIds,
            },
            found,
          );
          deleted = outcome.deleted;
          violations.push(...found.map((violation) => violation.code));
        }
      }
      if (deleted) return { deleted, violations, levelUp: null };

      const ticket = await getTicketByChannel(ctx.db, event.channelId);
      if (ticket) {
        const isStaff = (await ctx.authz.getHighestRank(event.authorId)) > 0;
        await ctx.tickets.recordMessage({
          channelId: event.channelId,
          discordMessageId: event.messageId,
          authorId: event.authorId,
          authorIsStaff: isStaff,
          content: event.content,
          attachments: event.attachments,
        });
      }

      const levelUp = await ctx.engagement.handleMessage(event.authorId, false);
      return { deleted, violations, levelUp: levelUp?.level ?? null };
    },

    async memberRemove(event) {
      const result = event.kicked ? ctx.raid.recordKick(event.userId) : ctx.raid.recordLeave(event.userId);
      await recordRaidSafely(ctx, event.kicked ? "mass_kick" : "mass_leave", result);
      return result.level;
    },

    async memberBan(event) {
      const result = ctx.raid.recordBan(event.userId);
      await recordRaidSafely(ctx, "mass_ban", result);
      return result.level;
    },
  };
}
