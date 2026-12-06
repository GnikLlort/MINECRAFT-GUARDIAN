import { join } from "node:path";
import type { Pool } from "pg";
import { backupFileName, createBackup, pruneBackups, verifyBackupFile } from "@guardian/backup";
import type { EngagementService, GiveawayService } from "@guardian/community";
import {
  backups as backupRecords,
  deleteSecurityEventsOlderThan,
  deleteVerificationAttemptsOlderThan,
  endPunishment,
  endTemporaryRole,
  expireWarnings,
  listDueAnnouncements,
  listDuePolls,
  listDuePunishments,
  listActiveTenants,
  listDueServers,
  listDueTemporaryRoles,
  getServerTenantScope,
  getActiveWorkerTenant,
  requireTenantId,
  listExpiredQuarantines,
  pruneExpiredOAuthStates,
  pruneExpiredSessions,
  releaseQuarantine as releaseQuarantineRow,
  runWithPlatformScope,
  runWithTenant,
  updateAnnouncement,
  updateMemberVerification,
  writeAuditLog,
  type Database,
} from "@guardian/database";
import { EntitlementService } from "@guardian/permissions";
import { isDue, type MinecraftMonitor } from "@guardian/minecraft";
import {
  pruneNotificationDeliveries,
  type NotificationDispatcher,
  type NotificationService,
} from "@guardian/notifications";
import type { VerificationService } from "@guardian/security";
import { NotFoundError, type DiscordGateway, type Logger } from "@guardian/shared";
import { eq, inArray } from "drizzle-orm";
import {
  PAYLOADS,
  QUEUE,
  type BackupCreatePayload,
  type MinecraftCheckPayload,
  type QueueName,
} from "./queues.js";

const DAY_MS = 86_400_000;
const SYSTEM_ACTOR = "system:worker";
const WORKER_CONTEXT_ACTOR = "service:worker";

export interface EnqueueOptions {
  singletonKey?: string;
  singletonSeconds?: number;
}

export interface JobDependencies {
  db: Database;
  /** Optional separate login for unscoped worker catalog capabilities; production normally uses db for both. */
  catalogDb?: Database;
  pool: Pool;
  discord: DiscordGateway;
  logger: Logger;
  guildId: string;
  monitor: MinecraftMonitor;
  notifications: NotificationService;
  /** Routes every notification to the channel configured for its category. */
  dispatcher: NotificationDispatcher;
  verification: VerificationService;
  giveaways: GiveawayService;
  engagement: EngagementService;
  backup: { key: Buffer; directory: string; retentionDays: number };
  /** Sends a job to a queue. Returns the job id, or null when deduplicated. */
  enqueue: (
    queue: QueueName,
    payload: Record<string, unknown>,
    options?: EnqueueOptions,
  ) => Promise<string | null>;
  now?: () => Date;
}

function currentTime(deps: JobDependencies): Date {
  return deps.now?.() ?? new Date();
}

/**
 * Runs `fn` once per active tenant, in that tenant's scope. One tenant that
 * throws never blocks the others; failures are logged and counted.
 */
async function forEachTenant(
  deps: JobDependencies,
  fn: (tenant: { id: string; guildId: string }) => Promise<void>,
): Promise<{ tenants: number; failed: number }> {
  const tenants = await listActiveTenants(deps.catalogDb ?? deps.db);
  let failed = 0;
  for (const tenant of tenants) {
    try {
      await runWithTenant(
        {
          tenantId: tenant.id,
          guildId: tenant.guildId,
          actor: { id: WORKER_CONTEXT_ACTOR, type: "service", purpose: "worker" },
        },
        () => fn(tenant),
      );
    } catch (error) {
      failed += 1;
      deps.logger.error({ err: error, tenantId: tenant.id }, "tenant job failed");
    }
  }
  return { tenants: tenants.length, failed };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs a Discord call that is allowed to fail with "not found": the member
 * may have left, or the ban may already be gone. Any other error is a real
 * failure and is retried on the next run.
 */
async function tolerateMissing(action: () => Promise<void>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (error) {
    if (error instanceof NotFoundError) return false;
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Minecraft                                                                   */
/* -------------------------------------------------------------------------- */

export async function dispatchMinecraftChecks(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  let servers = 0;
  let queued = 0;
  let maintenance = { started: 0, ended: 0, skipped: 0 };
  const outcome = await forEachTenant(deps, async (tenant) => {
    if (!(await new EntitlementService(deps.db).hasFeature(tenant.id, "minecraft.monitoring"))) return;
    const due = await listDueServers(deps.db, now);
    servers += due.length;
    for (const server of due) {
      if (!isDue(server, now)) continue;
      // The singleton key stops a second dispatcher from queueing the same
      // server again while its previous check is still within the window.
      const id = await deps.enqueue(
        QUEUE.minecraftCheck,
        { serverId: server.id, tenantId: tenant.id, guildId: tenant.guildId },
        { singletonKey: server.id, singletonSeconds: server.pollingIntervalSeconds },
      );
      if (id) queued += 1;
    }
    // Maintenance notices do not depend on a server being due for a check.
    const announced = await deps.monitor.announceMaintenance(now);
    maintenance = {
      started: maintenance.started + announced.started,
      ended: maintenance.ended + announced.ended,
      skipped: maintenance.skipped + announced.skipped,
    };
  });
  return outcome.tenants === 1 && outcome.failed === 0
    ? { servers, queued, maintenance }
    : { servers, queued, maintenance, tenants: outcome.tenants, failed: outcome.failed };
}

export async function runMinecraftCheck(
  deps: JobDependencies,
  payload: MinecraftCheckPayload,
): Promise<Record<string, unknown>> {
  // Jobs queued before the multi-tenant upgrade carry only the server id; the
  // owning tenant is then resolved from the row itself.
  const scope =
    payload.tenantId && payload.guildId
      ? { tenantId: payload.tenantId, guildId: payload.guildId }
      : await getServerTenantScope(deps.catalogDb ?? deps.db, payload.serverId);
  if (!scope) return { serverId: payload.serverId, skipped: true };
  const tenant = await getActiveWorkerTenant(deps.catalogDb ?? deps.db, scope.tenantId);
  if (
    !tenant ||
    tenant.guildId !== scope.guildId ||
    !(await new EntitlementService(deps.db).hasFeature(tenant.id, "minecraft.monitoring"))
  ) {
    return { serverId: payload.serverId, skipped: true };
  }
  return runWithTenant(
    { ...scope, actor: { id: WORKER_CONTEXT_ACTOR, type: "service", purpose: "worker" } },
    async () => {
      const outcome = await deps.monitor.checkServer(payload.serverId);
      if (!outcome) return { serverId: payload.serverId, skipped: true };
      return { serverId: payload.serverId, status: outcome.status, transition: outcome.transition };
    },
  );
}

/* -------------------------------------------------------------------------- */
/* Moderation                                                                  */
/* -------------------------------------------------------------------------- */

export async function expirePunishments(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  const due = await listDuePunishments(deps.db, now);
  let timeouts = 0;
  let bans = 0;
  let ended = 0;
  let failed = 0;

  for (const punishment of due) {
    try {
      if (punishment.type === "timeout") {
        await tolerateMissing(() =>
          deps.discord.clearTimeout(punishment.targetDiscordId, "Guardian: timeout expired"),
        );
        timeouts += 1;
      } else if (punishment.type === "ban") {
        await tolerateMissing(() =>
          deps.discord.unbanMember(punishment.targetDiscordId, "Guardian: ban expired"),
        );
        bans += 1;
      }
      // "kick" and "quarantine" rows have nothing to lift on Discord.
      if (await endPunishment(deps.db, punishment.id, { status: "expired", endReason: "expired" })) {
        ended += 1;
        await writeAuditLog(deps.db, {
          actorId: SYSTEM_ACTOR,
          actorType: "system",
          action: "moderation.punishment.expired",
          targetType: "user",
          targetId: punishment.targetDiscordId,
          result: "success",
          metadata: { punishmentId: punishment.id, type: punishment.type, caseId: punishment.caseId },
        });
      }
    } catch (error) {
      failed += 1;
      deps.logger.error({ err: error, punishmentId: punishment.id }, "expiring punishment failed");
    }
  }

  const warnings = await expireWarnings(deps.db, now);
  return { due: due.length, timeouts, bans, ended, failed, warnings };
}

/* -------------------------------------------------------------------------- */
/* Security                                                                    */
/* -------------------------------------------------------------------------- */

export async function expireSecurity(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  const expired = await listExpiredQuarantines(deps.db, now);
  let released = 0;
  let failed = 0;

  if (expired.length > 0) {
    // The bot's own user id is the actor, like every other automated action.
    const botUserId = (await deps.discord.getBotUser()).id;
    for (const record of expired) {
      const reason = "Quarantine period ended";
      try {
        if (
          await deps.verification.releaseQuarantine({
            discordId: record.discordId,
            actorId: botUserId,
            reason,
          })
        ) {
          released += 1;
        }
      } catch (error) {
        if (!(error instanceof NotFoundError)) {
          failed += 1;
          deps.logger.error({ err: error, discordId: record.discordId }, "releasing quarantine failed");
          continue;
        }
        // The member left the guild: the role is gone with them, so only the
        // database state has to catch up.
        await releaseQuarantineRow(deps.db, record.id, { releasedBy: botUserId, reason, status: "expired" });
        await updateMemberVerification(deps.db, record.discordId, {
          status: "released",
          decisionReason: reason,
          reviewedBy: botUserId,
          reviewedAt: now,
        });
        released += 1;
      }
    }
  }

  const sessions = await deps.verification.expireSessions();
  return { quarantines: expired.length, released, failed, sessions };
}

/* -------------------------------------------------------------------------- */
/* Notifications                                                               */
/* -------------------------------------------------------------------------- */

export async function retryNotifications(deps: JobDependencies): Promise<Record<string, unknown>> {
  const attempted = await deps.notifications.deliverPending(100);
  // Daily status summaries are de-duplicated per server per day, so calling
  // this more often than the schedule costs nothing.
  const statusUpdates = await deps.monitor.sendStatusUpdates(currentTime(deps));
  return { attempted, statusUpdates };
}

/* -------------------------------------------------------------------------- */
/* Community                                                                   */
/* -------------------------------------------------------------------------- */

export async function expireCommunity(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  let rolesEnded = 0;
  let failed = 0;

  const roles = await listDueTemporaryRoles(deps.db, now);
  for (const role of roles) {
    try {
      await tolerateMissing(() =>
        deps.discord.removeMemberRole(role.discordId, role.roleId, "Guardian: temporary role expired"),
      );
      if (await endTemporaryRole(deps.db, role.id, "expired")) {
        rolesEnded += 1;
        await writeAuditLog(deps.db, {
          actorId: SYSTEM_ACTOR,
          actorType: "system",
          action: "community.temporary_role.expired",
          targetType: "user",
          targetId: role.discordId,
          result: "success",
          metadata: { temporaryRoleId: role.id, roleId: role.roleId },
        });
      }
    } catch (error) {
      failed += 1;
      deps.logger.error({ err: error, temporaryRoleId: role.id }, "ending temporary role failed");
    }
  }

  const giveaways = await deps.giveaways.endDue(now);

  const polls = await listDuePolls(deps.db, now);
  let pollsClosed = 0;
  for (const poll of polls) {
    try {
      const { poll: closed, results } = await deps.engagement.closePoll(poll.id);
      pollsClosed += 1;
      await deps.engagement.announcePollResults(closed, results);
    } catch (error) {
      failed += 1;
      deps.logger.error({ err: error, pollId: poll.id }, "closing poll failed");
    }
  }

  const announcements = await listDueAnnouncements(deps.db, now);
  let announcementsSent = 0;
  for (const announcement of announcements) {
    // The channel was chosen for this announcement, so it overrides the
    // category default. A disabled category leaves the row pending.
    const outcome = await deps.dispatcher.dispatch({
      category: "community.event",
      kind: "community.announcement",
      dedupeKey: `announcement:${announcement.id}`,
      subject: announcement.content.slice(0, 100),
      channelOverride: announcement.channelId,
      payload: { content: announcement.content },
    });
    if (outcome.status === "sent" || outcome.status === "queued" || outcome.status === "deduplicated") {
      await updateAnnouncement(deps.db, announcement.id, { status: "sent", sentAt: now, errorMessage: null });
      announcementsSent += 1;
    } else if (outcome.status === "failed") {
      // A channel that is gone or forbidden will never work.
      await updateAnnouncement(deps.db, announcement.id, {
        status: "failed",
        errorMessage: (outcome.error ?? "Delivery failed").slice(0, 500),
      });
      failed += 1;
    }
  }

  const [giveawayReminders, eventReminders] = await Promise.all([
    deps.giveaways.sendEndingReminders(now).catch((error: unknown) => {
      deps.logger.error({ err: error }, "giveaway reminders failed");
      return 0;
    }),
    deps.engagement.sendEventReminders(now).catch((error: unknown) => {
      deps.logger.error({ err: error }, "event reminders failed");
      return 0;
    }),
  ]);

  return {
    roles: roles.length,
    rolesEnded,
    giveaways,
    polls: polls.length,
    pollsClosed,
    announcements: announcements.length,
    announcementsSent,
    giveawayReminders,
    eventReminders,
    failed,
  };
}

/* -------------------------------------------------------------------------- */
/* Maintenance                                                                 */
/* -------------------------------------------------------------------------- */

/** Retention of operational data that has no dashboard setting. The audit log is never pruned. */
export const RETENTION = {
  notificationsDays: 30,
} as const;

/** Global retention: sessions and OAuth states are not tenant-owned. */
export async function pruneGlobalData(deps: JobDependencies): Promise<Record<string, unknown>> {
  return runWithPlatformScope(async () => ({
    sessions: await pruneExpiredSessions(deps.db),
    oauthStates: await pruneExpiredOAuthStates(deps.db),
  }));
}

export async function pruneData(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  // Security retention is configurable per tenant from the dashboard.
  const retention = await deps.verification.configService.get("retention");
  const tenantId = await requireTenantId(deps.db);
  const resolved = await new EntitlementService(deps.db).resolve(tenantId);
  const history = resolved.entitlements["minecraft.history_days"];
  // Disabled, unlimited, missing or invalid retention never causes deletion.
  const historyDays =
    history.enabled && Number.isSafeInteger(history.limitValue) && (history.limitValue ?? 0) > 0
      ? history.limitValue
      : null;
  const results = {
    notifications: await pruneNotificationDeliveries(
      deps.db,
      new Date(now.getTime() - RETENTION.notificationsDays * DAY_MS),
    ),
    verificationAttempts: await deleteVerificationAttemptsOlderThan(
      deps.db,
      new Date(now.getTime() - retention.verificationAttemptsDays * DAY_MS),
    ),
    securityEvents: await deleteSecurityEventsOlderThan(
      deps.db,
      new Date(now.getTime() - retention.securityEventsDays * DAY_MS),
    ),
    minecraftChecks: historyDays === null ? 0 : await deps.monitor.pruneHistory(historyDays),
  };
  await writeAuditLog(deps.db, {
    actorId: SYSTEM_ACTOR,
    actorType: "system",
    action: "maintenance.pruned",
    result: "success",
    metadata: results,
  });
  return results;
}

/* -------------------------------------------------------------------------- */
/* Backups                                                                     */
/* -------------------------------------------------------------------------- */

export async function createBackupJob(
  deps: JobDependencies,
  payload: BackupCreatePayload,
): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  const { key, directory, retentionDays } = deps.backup;
  const fileName = backupFileName(now);
  const [record] = await deps.db
    .insert(backupRecords)
    .values({
      filename: fileName,
      storagePath: join(directory, fileName),
      status: "in_progress",
      triggeredBy: payload.triggeredBy,
      startedAt: now,
      retentionExpiresAt: new Date(now.getTime() + retentionDays * DAY_MS),
    })
    .returning({ id: backupRecords.id });
  if (!record) throw new Error("Could not record the backup");

  try {
    const result = await createBackup(deps.pool, { key, directory, fileName, now });
    const verification = await verifyBackupFile(result.file, key);
    const finishedAt = currentTime(deps);
    await deps.db
      .update(backupRecords)
      .set({
        status: verification.ok ? "verified" : "completed",
        sizeBytes: result.sizeBytes,
        checksumSha256: result.checksumSha256,
        completedAt: finishedAt,
        verifiedAt: verification.ok ? finishedAt : null,
        verificationResult: verification.ok ? "ok" : verification.errors.join("; ").slice(0, 500),
        metadata: {
          tables: result.manifest.tables.length,
          rows: result.totalRows,
          durationMs: result.durationMs,
        },
      })
      .where(eq(backupRecords.id, record.id));
    await writeAuditLog(deps.db, {
      actorId: payload.triggeredBy,
      actorType: payload.triggeredBy.startsWith("system:") ? "system" : "console",
      action: "backup.created",
      targetType: "backup",
      targetId: fileName,
      result: "success",
      metadata: { sizeBytes: result.sizeBytes, rows: result.totalRows, verified: verification.ok },
    });
    return {
      fileName,
      sizeBytes: result.sizeBytes,
      rows: result.totalRows,
      verified: verification.ok,
      errors: verification.errors,
    };
  } catch (error) {
    await deps.db
      .update(backupRecords)
      .set({ status: "failed", completedAt: currentTime(deps), errorMessage: describe(error).slice(0, 1000) })
      .where(eq(backupRecords.id, record.id))
      .catch(() => undefined);
    throw error;
  }
}

export async function pruneBackupsJob(deps: JobDependencies): Promise<Record<string, unknown>> {
  const now = currentTime(deps);
  const result = await pruneBackups(deps.backup.directory, { retentionDays: deps.backup.retentionDays, now });
  if (result.deleted.length > 0) {
    await deps.db
      .update(backupRecords)
      .set({ status: "deleted" })
      .where(inArray(backupRecords.filename, result.deleted));
  }
  return { deleted: result.deleted.length, kept: result.kept.length };
}

/* -------------------------------------------------------------------------- */
/* Dispatcher                                                                  */
/* -------------------------------------------------------------------------- */

export type JobRunner = (queue: QueueName, payload: unknown) => Promise<Record<string, unknown>>;

/** Validates the payload of every job and runs the matching handler. */
export function createJobRunner(deps: JobDependencies): JobRunner {
  const fanOut = async (fn: (deps: JobDependencies) => Promise<Record<string, unknown>>) => {
    const totals: Record<string, unknown>[] = [];
    const outcome = await forEachTenant(deps, async () => {
      totals.push(await fn(deps));
    });
    // Keep the historical single-tenant result shape; aggregate only when the
    // deployment really has several tenants.
    if (outcome.tenants === 1 && outcome.failed === 0) return totals[0] ?? {};
    return { tenants: outcome.tenants, failed: outcome.failed, results: totals };
  };

  return async (queue, payload) => {
    switch (queue) {
      case QUEUE.minecraftDispatch:
        PAYLOADS[queue].parse(payload);
        return dispatchMinecraftChecks(deps);
      case QUEUE.minecraftCheck:
        return runMinecraftCheck(deps, PAYLOADS[queue].parse(payload));
      case QUEUE.moderationExpire:
        PAYLOADS[queue].parse(payload);
        return fanOut(expirePunishments);
      case QUEUE.securityExpire:
        PAYLOADS[queue].parse(payload);
        return fanOut(expireSecurity);
      case QUEUE.notificationsRetry:
        PAYLOADS[queue].parse(payload);
        return fanOut(retryNotifications);
      case QUEUE.communityExpire:
        PAYLOADS[queue].parse(payload);
        return fanOut(expireCommunity);
      case QUEUE.maintenancePrune: {
        PAYLOADS[queue].parse(payload);
        const global = await pruneGlobalData(deps);
        const tenants = await fanOut(pruneData);
        if (!("tenants" in tenants)) return { ...global, ...(tenants as Record<string, unknown>) };
        return { global, tenants };
      }
      case QUEUE.backupCreate:
        return runWithPlatformScope(() => createBackupJob(deps, PAYLOADS[queue].parse(payload)));
      case QUEUE.backupPrune:
        PAYLOADS[queue].parse(payload);
        return runWithPlatformScope(() => pruneBackupsJob(deps));
      default: {
        const unknown: never = queue;
        throw new Error(`Unknown queue: ${String(unknown)}`);
      }
    }
  };
}
