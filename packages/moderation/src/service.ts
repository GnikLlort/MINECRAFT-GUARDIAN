import {
  currentGuildId,
  createAppeal,
  createCase,
  createEvidence,
  createPunishment,
  createWarning,
  endPunishment,
  getActivePunishment,
  getAppealById,
  getCaseById,
  getCaseByNumber,
  getOpenAppealForCase,
  listActiveWarnings,
  listAppeals,
  listCases,
  listEvidence,
  removeWarning,
  reviewAppeal,
  sumActiveWarningPoints,
  updateCase,
  writeAuditLog,
  type CaseEvidence,
  type Database,
  type ModerationCaseRow,
  type SettingsRepository,
  type WarningRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import { AuthorizationService } from "@guardian/permissions";
import {
  ConflictError,
  DAY_MS,
  ForbiddenError,
  NotFoundError,
  SECOND_MS,
  ValidationError,
  sanitizePlainText,
  type DiscordGateway,
  type DiscordMessagePayload,
  type Logger,
} from "@guardian/shared";
import { ModerationConfigSchema, type ModerationConfig } from "./config.js";

export interface ModerationServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  /** Resolves the destination of every moderation notification. */
  dispatcher: NotificationDispatcher;
  authz: AuthorizationService;
  logger: Logger;
  ownerDiscordId: string;
  guildId: string;
}

export interface ModerationInput {
  targetId: string;
  moderatorId: string;
  reason: string;
  evidence?: CaseEvidence;
  ipAddress?: string | null;
  /** Set for automated actions. */
  source?: "manual" | "automod" | "system";
  /**
   * Actor recorded in the audit log. Defaults to `moderatorId`. Automated
   * actions set it to `system:<name>` while the case itself is attributed to
   * the bot account that performed the action.
   */
  auditActorId?: string;
}

export interface WarnInput extends ModerationInput {
  severity?: WarningRow["severity"];
  points?: number;
}

export interface TimeoutInput extends ModerationInput {
  durationSeconds: number;
}

export interface BanInput extends ModerationInput {
  deleteMessageSeconds?: number;
}

const MIN_REASON_LENGTH = 3;
const MAX_REASON_LENGTH = 500;
const MAX_TIMEOUT_SECONDS = 28 * 24 * 3_600;
const SEVERITY_POINTS: Record<WarningRow["severity"], number> = { minor: 1, moderate: 2, severe: 3 };

/** The notification category a case belongs to. */
export function categoryForCase(moderationCase: Pick<ModerationCaseRow, "action" | "source">): string {
  if (moderationCase.source === "automod") return "moderation.automod";
  switch (moderationCase.action) {
    case "ban":
    case "unban":
      return "moderation.ban";
    case "kick":
      return "moderation.kick";
    case "timeout":
    case "untimeout":
      return "moderation.timeout";
    case "warn":
      return "moderation.warning";
    case "purge":
      return "moderation.message_delete";
    default:
      return "moderation.case_update";
  }
}

function cleanReason(reason: string): string {
  const cleaned = sanitizePlainText(reason, MAX_REASON_LENGTH);
  if (cleaned.length < MIN_REASON_LENGTH) {
    throw new ValidationError(`Reason must be at least ${MIN_REASON_LENGTH} characters`);
  }
  return cleaned;
}

/**
 * Moderation cases, warnings, punishments and appeals.
 *
 * Every case is created in a database transaction together with its warning /
 * punishment row and its audit entry. The owner can never be moderated through
 * this service, and an actor can only moderate accounts of lower rank.
 */
export class ModerationService {
  private readonly settingsKey = "moderation.config";

  constructor(private readonly options: ModerationServiceOptions) {}

  async getConfig(): Promise<ModerationConfig> {
    return this.options.settings.get(
      this.settingsKey,
      ModerationConfigSchema,
      ModerationConfigSchema.parse(undefined),
    );
  }

  async updateConfig(value: unknown, actorId: string): Promise<ModerationConfig> {
    const parsed = ModerationConfigSchema.safeParse(value);
    if (!parsed.success) throw new ValidationError("Invalid moderation configuration", parsed.error.issues);
    const before = await this.getConfig();
    const after = await this.options.settings.set(
      this.settingsKey,
      parsed.data,
      ModerationConfigSchema,
      actorId,
    );
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "moderation.config.updated",
      targetType: "settings",
      targetId: this.settingsKey,
      result: "success",
      metadata: {
        changedKeys: Object.keys(after).filter(
          (key) =>
            JSON.stringify(after[key as keyof ModerationConfig]) !==
            JSON.stringify(before[key as keyof ModerationConfig]),
        ),
      },
    });
    return after;
  }

  /**
   * Owner protection, scoped to the tenant: the owner of this server cannot
   * be moderated. It applies to automated actions as well. The platform owner
   * of a different deployment has no immunity here.
   */
  private async assertTargetAllowed(targetId: string, action: string): Promise<void> {
    if (await this.options.authz.isTenantOwner(targetId)) {
      throw new ForbiddenError(`The owner of this server cannot be ${action}`);
    }
  }

  private async assertMayModerate(actorId: string, targetId: string, action: string): Promise<void> {
    await this.assertTargetAllowed(targetId, action);
    if (actorId === targetId) throw new ForbiddenError("You cannot moderate your own account");
    await this.options.authz.assertCanManageTarget(actorId, targetId);
  }

  private actorType(actorId: string): "discord_user" | "system" {
    return actorId.startsWith("system:") ? "system" : "discord_user";
  }

  private async notifyTarget(targetId: string, payload: DiscordMessagePayload): Promise<void> {
    try {
      await this.options.discord.sendDirectMessage(targetId, payload);
    } catch (error) {
      this.options.logger.warn({ err: error, targetId }, "moderation DM failed");
    }
  }

  private async logToModChannel(
    moderationCase: ModerationCaseRow,
    extra?: string,
    category?: string,
    dedupeKey?: string,
  ): Promise<void> {
    const config = await this.getConfig();
    await this.options.dispatcher
      .dispatch({
        category: category ?? categoryForCase(moderationCase),
        kind: "moderation.case",
        // A second log entry about the same case (an appeal decision) needs
        // its own key, or it would be treated as a duplicate of the first.
        dedupeKey: dedupeKey ?? `case:${moderationCase.id}`,
        subject: `Case #${moderationCase.caseNumber}`,
        fallbackChannelId: config.modLogChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `Case #${moderationCase.caseNumber} — ${moderationCase.action}`,
              color: EMBED_COLORS.warning,
              fields: [
                { name: "Member", value: `<@${moderationCase.targetDiscordId}>`, inline: true },
                {
                  name: "Moderator",
                  value: moderationCase.moderatorDiscordId.startsWith("system:")
                    ? moderationCase.moderatorDiscordId
                    : `<@${moderationCase.moderatorDiscordId}>`,
                  inline: true,
                },
                { name: "Reason", value: moderationCase.reason },
                ...(extra ? [{ name: "Details", value: extra }] : []),
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) =>
        this.options.logger.error({ err: error, caseId: moderationCase.id }, "mod log delivery failed"),
      );
  }

  /* ------------------------------- warnings -------------------------------- */

  async warn(
    input: WarnInput,
  ): Promise<{ moderationCase: ModerationCaseRow; warning: WarningRow; activePoints: number }> {
    const { db } = this.options;
    const source = input.source ?? "manual";
    if (source === "manual") await this.assertMayModerate(input.moderatorId, input.targetId, "warned");
    else await this.assertTargetAllowed(input.targetId, "warned");

    const reason = cleanReason(input.reason);
    const severity = input.severity ?? "minor";
    const points = input.points ?? SEVERITY_POINTS[severity];
    if (!Number.isInteger(points) || points < 0 || points > 100)
      throw new ValidationError("Points must be an integer between 0 and 100");
    const config = await this.getConfig();
    const expiresAt =
      config.warningExpiryDays > 0 ? new Date(Date.now() + config.warningExpiryDays * DAY_MS) : null;

    const result = await db.transaction(async (tx) => {
      const moderationCase = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "warn",
        reason,
        source,
        evidence: input.evidence ?? {},
      });
      const warning = await createWarning(tx, {
        caseId: moderationCase.id,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        reason,
        severity,
        points,
        expiresAt,
      });
      const activePoints = await sumActiveWarningPoints(tx, input.targetId);
      await writeAuditLog(tx, {
        actorId: input.auditActorId ?? input.moderatorId,
        actorType: this.actorType(input.auditActorId ?? input.moderatorId),
        action: "moderation.warn",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: moderationCase.caseNumber, severity, points, source },
        ipAddress: input.ipAddress ?? null,
      });
      return { moderationCase, warning, activePoints };
    });

    if (config.dmOnWarning) {
      await this.notifyTarget(input.targetId, {
        embeds: [
          buildEmbed({
            title: `You received a warning (case #${result.moderationCase.caseNumber})`,
            description: reason,
            color: EMBED_COLORS.warning,
            fields: [{ name: "Severity", value: severity, inline: true }],
          }),
        ],
      });
    }
    await this.logToModChannel(result.moderationCase, `Severity: ${severity}, points: ${points}`);
    return result;
  }

  async removeWarning(input: {
    warningId: string;
    actorId: string;
    reason: string;
    ipAddress?: string | null;
  }): Promise<WarningRow> {
    const { db } = this.options;
    const reason = cleanReason(input.reason);
    const warning = await removeWarning(db, input.warningId, { removedBy: input.actorId, reason });
    if (!warning) throw new NotFoundError("Active warning not found");
    await writeAuditLog(db, {
      actorId: input.actorId,
      actorType: "discord_user",
      action: "moderation.warning_removed",
      targetType: "user",
      targetId: warning.targetDiscordId,
      result: "success",
      metadata: { warningId: warning.id, caseId: warning.caseId, reason },
      ipAddress: input.ipAddress ?? null,
    });
    return warning;
  }

  /* ------------------------------ punishments ------------------------------ */

  async timeout(input: TimeoutInput): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    const source = input.source ?? "manual";
    if (source === "manual") await this.assertMayModerate(input.moderatorId, input.targetId, "timed out");
    else await this.assertTargetAllowed(input.targetId, "timed out");

    const reason = cleanReason(input.reason);
    if (
      !Number.isInteger(input.durationSeconds) ||
      input.durationSeconds < 60 ||
      input.durationSeconds > MAX_TIMEOUT_SECONDS
    ) {
      throw new ValidationError("Timeout duration must be between 60 seconds and 28 days");
    }
    const until = new Date(Date.now() + input.durationSeconds * SECOND_MS);

    await discord.timeoutMember(input.targetId, until, `Guardian: ${reason}`.slice(0, 512));
    try {
      const moderationCase = await db.transaction(async (tx) => {
        const created = await createCase(tx, {
          guildId: currentGuildId() ?? this.options.guildId,
          targetDiscordId: input.targetId,
          moderatorDiscordId: input.moderatorId,
          action: "timeout",
          reason,
          durationSeconds: input.durationSeconds,
          expiresAt: until,
          source,
          evidence: input.evidence ?? {},
        });
        await createPunishment(tx, {
          caseId: created.id,
          targetDiscordId: input.targetId,
          type: "timeout",
          expiresAt: until,
        });
        await writeAuditLog(tx, {
          actorId: input.auditActorId ?? input.moderatorId,
          actorType: this.actorType(input.auditActorId ?? input.moderatorId),
          action: "moderation.timeout",
          targetType: "user",
          targetId: input.targetId,
          result: "success",
          metadata: {
            caseNumber: created.caseNumber,
            durationSeconds: input.durationSeconds,
            until: until.toISOString(),
            source,
          },
          ipAddress: input.ipAddress ?? null,
        });
        return created;
      });
      await this.afterPunishment(
        moderationCase,
        `Duration: ${Math.round(input.durationSeconds / 60)} minutes`,
      );
      return moderationCase;
    } catch (error) {
      // Undo the Discord-side action so the member is not left timed out
      // without a case.
      await discord
        .clearTimeout(input.targetId, "Guardian: timeout could not be recorded")
        .catch(() => undefined);
      throw error;
    }
  }

  async untimeout(input: ModerationInput): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    await this.assertMayModerate(input.moderatorId, input.targetId, "moderated");
    const reason = cleanReason(input.reason);
    await discord.clearTimeout(input.targetId, `Guardian: ${reason}`.slice(0, 512));
    const moderationCase = await db.transaction(async (tx) => {
      const active = await getActivePunishment(tx, input.targetId, "timeout");
      if (active) await endPunishment(tx, active.id, { status: "revoked", endReason: reason });
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "untimeout",
        reason,
      });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.untimeout",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: created.caseNumber },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.logToModChannel(moderationCase);
    return moderationCase;
  }

  async kick(input: ModerationInput): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    await this.assertMayModerate(input.moderatorId, input.targetId, "kicked");
    const reason = cleanReason(input.reason);
    await discord.kickMember(input.targetId, `Guardian: ${reason}`.slice(0, 512));
    const moderationCase = await db.transaction(async (tx) => {
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "kick",
        reason,
        evidence: input.evidence ?? {},
      });
      await createPunishment(tx, { caseId: created.id, targetDiscordId: input.targetId, type: "kick" });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.kick",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: created.caseNumber },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.afterPunishment(moderationCase);
    return moderationCase;
  }

  async ban(input: BanInput): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    await this.assertMayModerate(input.moderatorId, input.targetId, "banned");
    const reason = cleanReason(input.reason);
    const existing = await getActivePunishment(db, input.targetId, "ban");
    if (existing) throw new ConflictError("Member is already banned");

    const deleteSeconds = Math.max(0, Math.min(604_800, Math.floor(input.deleteMessageSeconds ?? 0)));
    await discord.banMember(input.targetId, `Guardian: ${reason}`.slice(0, 512), deleteSeconds);
    const moderationCase = await db.transaction(async (tx) => {
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "ban",
        reason,
        evidence: input.evidence ?? {},
        metadata: { deleteMessageSeconds: deleteSeconds },
      });
      await createPunishment(tx, { caseId: created.id, targetDiscordId: input.targetId, type: "ban" });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.ban",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: created.caseNumber, deleteMessageSeconds: deleteSeconds },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.afterPunishment(moderationCase);
    return moderationCase;
  }

  async unban(input: ModerationInput): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    await this.assertMayModerate(input.moderatorId, input.targetId, "moderated");
    const reason = cleanReason(input.reason);
    const active = await getActivePunishment(db, input.targetId, "ban");
    if (!active) throw new NotFoundError("Member does not have an active ban");

    await discord.unbanMember(input.targetId, `Guardian: ${reason}`.slice(0, 512));
    const moderationCase = await db.transaction(async (tx) => {
      await endPunishment(tx, active.id, { status: "revoked", endReason: reason });
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "unban",
        reason,
      });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.unban",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: created.caseNumber, punishmentId: active.id },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.logToModChannel(moderationCase);
    return moderationCase;
  }

  private async afterPunishment(moderationCase: ModerationCaseRow, extra?: string): Promise<void> {
    const config = await this.getConfig();
    if (config.dmOnPunishment) {
      await this.notifyTarget(moderationCase.targetDiscordId, {
        embeds: [
          buildEmbed({
            title: `Moderation action: ${moderationCase.action}`,
            description: moderationCase.reason,
            color: EMBED_COLORS.danger,
            fields: [{ name: "Case", value: `#${moderationCase.caseNumber}`, inline: true }],
          }),
        ],
      });
    }
    await this.logToModChannel(moderationCase, extra);
  }

  /* ----------------------------- channel actions --------------------------- */

  async purge(input: {
    channelId: string;
    moderatorId: string;
    count: number;
    reason: string;
    targetId?: string;
    ipAddress?: string | null;
  }): Promise<{ moderationCase: ModerationCaseRow; deleted: number }> {
    const { db, discord } = this.options;
    const config = await this.getConfig();
    const reason = cleanReason(input.reason);
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > config.purgeMaxMessages) {
      throw new ValidationError(`Count must be between 1 and ${config.purgeMaxMessages}`);
    }
    if (input.targetId) await this.assertTargetAllowed(input.targetId, "purged");

    const messages = await discord.getChannelMessages(input.channelId, { limit: input.count });
    const ids = messages
      .filter((message) => !input.targetId || message.authorId === input.targetId)
      .map((message) => message.id);
    const deleted = await discord.bulkDeleteMessages(
      input.channelId,
      ids,
      `Guardian purge: ${reason}`.slice(0, 512),
    );

    const moderationCase = await db.transaction(async (tx) => {
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId ?? input.channelId,
        moderatorDiscordId: input.moderatorId,
        action: "purge",
        reason,
        metadata: { channelId: input.channelId, requested: input.count, deleted },
      });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.purge",
        targetType: "channel",
        targetId: input.channelId,
        result: "success",
        metadata: { caseNumber: created.caseNumber, deleted, targetId: input.targetId ?? null },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.logToModChannel(moderationCase, `Deleted ${deleted} message(s) in <#${input.channelId}>`);
    return { moderationCase, deleted };
  }

  async slowmode(input: {
    channelId: string;
    moderatorId: string;
    seconds: number;
    reason: string;
    ipAddress?: string | null;
  }): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    const reason = cleanReason(input.reason);
    if (!Number.isInteger(input.seconds) || input.seconds < 0 || input.seconds > 21_600) {
      throw new ValidationError("Slowmode must be between 0 and 21600 seconds");
    }
    await discord.setChannelSlowmode(input.channelId, input.seconds, `Guardian: ${reason}`.slice(0, 512));
    const moderationCase = await db.transaction(async (tx) => {
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.channelId,
        moderatorDiscordId: input.moderatorId,
        action: "slowmode",
        reason,
        metadata: { channelId: input.channelId, seconds: input.seconds },
      });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.slowmode",
        targetType: "channel",
        targetId: input.channelId,
        result: "success",
        metadata: { caseNumber: created.caseNumber, seconds: input.seconds },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
    await this.logToModChannel(moderationCase, `Slowmode: ${input.seconds}s`);
    return moderationCase;
  }

  /** Staff-only note. The member is not notified. */
  async note(input: ModerationInput): Promise<ModerationCaseRow> {
    const { db } = this.options;
    await this.assertMayModerate(input.moderatorId, input.targetId, "noted");
    const reason = cleanReason(input.reason);
    return db.transaction(async (tx) => {
      const created = await createCase(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        targetDiscordId: input.targetId,
        moderatorDiscordId: input.moderatorId,
        action: "note",
        reason,
        evidence: input.evidence ?? {},
      });
      await writeAuditLog(tx, {
        actorId: input.moderatorId,
        actorType: "discord_user",
        action: "moderation.note",
        targetType: "user",
        targetId: input.targetId,
        result: "success",
        metadata: { caseNumber: created.caseNumber },
        ipAddress: input.ipAddress ?? null,
      });
      return created;
    });
  }

  /* --------------------------------- cases --------------------------------- */

  async getCase(
    caseId: string,
  ): Promise<{ moderationCase: ModerationCaseRow; evidence: Awaited<ReturnType<typeof listEvidence>> }> {
    const moderationCase = await getCaseById(this.options.db, caseId);
    if (!moderationCase || moderationCase.deletedAt) throw new NotFoundError("Case not found");
    return { moderationCase, evidence: await listEvidence(this.options.db, caseId) };
  }

  /** Looks a case up by the number shown to staff. */
  async getCaseByNumber(
    caseNumber: number,
  ): Promise<{ moderationCase: ModerationCaseRow; evidence: Awaited<ReturnType<typeof listEvidence>> }> {
    const moderationCase = await getCaseByNumber(this.options.db, caseNumber);
    if (!moderationCase || moderationCase.deletedAt) throw new NotFoundError("Case not found");
    return { moderationCase, evidence: await listEvidence(this.options.db, moderationCase.id) };
  }

  listCases(filters: Parameters<typeof listCases>[1]) {
    return listCases(this.options.db, filters);
  }

  async addEvidence(
    caseId: string,
    input: Omit<Parameters<typeof createEvidence>[1], "caseId">,
  ): Promise<void> {
    const moderationCase = await getCaseById(this.options.db, caseId);
    if (!moderationCase) throw new NotFoundError("Case not found");
    await createEvidence(this.options.db, { ...input, caseId });
  }

  async editCaseReason(input: {
    caseId: string;
    actorId: string;
    reason: string;
    ipAddress?: string | null;
  }): Promise<ModerationCaseRow> {
    const { db } = this.options;
    const reason = cleanReason(input.reason);
    const existing = await getCaseById(db, input.caseId);
    if (!existing || existing.deletedAt) throw new NotFoundError("Case not found");
    const updated = await db.transaction(async (tx) => {
      const row = await updateCase(tx, input.caseId, { reason });
      await writeAuditLog(tx, {
        actorId: input.actorId,
        actorType: "discord_user",
        action: "moderation.case_edited",
        targetType: "case",
        targetId: input.caseId,
        result: "success",
        metadata: { caseNumber: existing.caseNumber, previousReason: existing.reason },
        ipAddress: input.ipAddress ?? null,
      });
      return row;
    });
    if (!updated) throw new NotFoundError("Case not found");
    return updated;
  }

  /** Soft-deletes a case. The row and its audit trail are kept. */
  async deleteCase(input: {
    caseId: string;
    actorId: string;
    reason: string;
    ipAddress?: string | null;
  }): Promise<void> {
    const { db } = this.options;
    const reason = cleanReason(input.reason);
    const existing = await getCaseById(db, input.caseId);
    if (!existing || existing.deletedAt) throw new NotFoundError("Case not found");
    await db.transaction(async (tx) => {
      await updateCase(tx, input.caseId, { deletedAt: new Date() });
      await writeAuditLog(tx, {
        actorId: input.actorId,
        actorType: "discord_user",
        action: "moderation.case_deleted",
        targetType: "case",
        targetId: input.caseId,
        result: "success",
        metadata: { caseNumber: existing.caseNumber, reason },
        ipAddress: input.ipAddress ?? null,
      });
    });
  }

  async listWarnings(targetId: string): Promise<WarningRow[]> {
    return listActiveWarnings(this.options.db, targetId);
  }

  /* -------------------------------- appeals -------------------------------- */

  async submitAppeal(input: {
    caseId: string;
    submittedBy: string;
    reason: string;
  }): Promise<{ appealId: string }> {
    const { db } = this.options;
    const reason = cleanReason(input.reason);
    const moderationCase = await getCaseById(db, input.caseId);
    if (!moderationCase || moderationCase.deletedAt) throw new NotFoundError("Case not found");
    if (moderationCase.targetDiscordId !== input.submittedBy) {
      throw new ForbiddenError("Only the member the case was opened against can appeal it");
    }
    if (!["ban", "kick", "timeout", "quarantine"].includes(moderationCase.action)) {
      throw new ValidationError("This case type cannot be appealed");
    }
    if (await getOpenAppealForCase(db, input.caseId))
      throw new ConflictError("An appeal for this case is already pending");

    const appealId = await db.transaction(async (tx) => {
      const appeal = await createAppeal(tx, {
        caseId: input.caseId,
        targetDiscordId: moderationCase.targetDiscordId,
        submittedBy: input.submittedBy,
        reason,
      });
      await updateCase(tx, input.caseId, { appealStatus: "pending" });
      await writeAuditLog(tx, {
        actorId: input.submittedBy,
        actorType: "discord_user",
        action: "moderation.appeal_submitted",
        targetType: "case",
        targetId: input.caseId,
        result: "success",
        metadata: { appealId: appeal.id, caseNumber: moderationCase.caseNumber },
      });
      return appeal.id;
    });
    const config = await this.getConfig();
    await this.options.dispatcher
      .dispatch({
        category: "moderation.appeal",
        kind: "moderation.appeal",
        dedupeKey: `appeal:${appealId}`,
        subject: `Case #${moderationCase.caseNumber}`,
        fallbackChannelId: config.appealChannelId ?? config.modLogChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `Appeal submitted for case #${moderationCase.caseNumber}`,
              description: reason,
              color: EMBED_COLORS.info,
              fields: [{ name: "Member", value: `<@${moderationCase.targetDiscordId}>`, inline: true }],
            }),
          ],
        },
      })
      .catch((error: unknown) =>
        this.options.logger.error({ err: error, appealId }, "appeal notification failed"),
      );
    return { appealId };
  }

  async reviewAppeal(input: {
    appealId: string;
    reviewerId: string;
    decision: "approved" | "denied";
    notes: string;
    ipAddress?: string | null;
  }): Promise<ModerationCaseRow> {
    const { db, discord } = this.options;
    const notes = cleanReason(input.notes);
    const appeal = await getAppealById(db, input.appealId);
    if (!appeal) throw new NotFoundError("Appeal not found");
    if (appeal.status !== "pending") throw new ConflictError("Appeal has already been decided");
    await this.assertMayModerate(input.reviewerId, appeal.targetDiscordId, "reviewed");

    const moderationCase = await getCaseById(db, appeal.caseId);
    if (!moderationCase) throw new NotFoundError("Case not found");

    if (input.decision === "approved") {
      // Lift the Discord-side punishment before recording the decision.
      if (moderationCase.action === "ban") {
        await discord.unbanMember(
          moderationCase.targetDiscordId,
          `Guardian appeal approved: ${notes}`.slice(0, 512),
        );
      } else if (moderationCase.action === "timeout") {
        await discord.clearTimeout(
          moderationCase.targetDiscordId,
          `Guardian appeal approved: ${notes}`.slice(0, 512),
        );
      }
    }

    const updated = await db.transaction(async (tx) => {
      const reviewed = await reviewAppeal(tx, input.appealId, {
        status: input.decision,
        reviewedBy: input.reviewerId,
        reviewNotes: notes,
      });
      if (!reviewed) throw new ConflictError("Appeal has already been decided");
      if (input.decision === "approved") {
        const punishmentType =
          moderationCase.action === "ban" ? "ban" : moderationCase.action === "timeout" ? "timeout" : null;
        if (punishmentType) {
          const active = await getActivePunishment(tx, moderationCase.targetDiscordId, punishmentType);
          if (active)
            await endPunishment(tx, active.id, { status: "revoked", endReason: `Appeal approved: ${notes}` });
        }
      }
      const row = await updateCase(tx, appeal.caseId, { appealStatus: input.decision });
      await writeAuditLog(tx, {
        actorId: input.reviewerId,
        actorType: "discord_user",
        action: `moderation.appeal_${input.decision}`,
        targetType: "case",
        targetId: appeal.caseId,
        result: "success",
        metadata: { appealId: appeal.id, caseNumber: moderationCase.caseNumber, notes },
        ipAddress: input.ipAddress ?? null,
      });
      return row;
    });
    if (!updated) throw new NotFoundError("Case not found");

    const config = await this.getConfig();
    if (config.dmOnPunishment) {
      await this.notifyTarget(appeal.targetDiscordId, {
        embeds: [
          buildEmbed({
            title: `Your appeal for case #${moderationCase.caseNumber} was ${input.decision}`,
            description: notes,
            color: input.decision === "approved" ? EMBED_COLORS.success : EMBED_COLORS.danger,
          }),
        ],
      });
    }
    await this.logToModChannel(
      updated,
      `Appeal ${input.decision} by <@${input.reviewerId}>`,
      "moderation.appeal_decision",
      `appeal-decision:${appeal.id}`,
    );
    return updated;
  }

  listAppeals(filters: Parameters<typeof listAppeals>[1]) {
    return listAppeals(this.options.db, filters);
  }
}
