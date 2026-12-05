import { z } from "zod";
import { sql } from "drizzle-orm";
import { EntitlementService } from "@guardian/permissions";
import {
  createIncident,
  createMaintenanceWindow,
  createServer,
  deleteChecksOlderThan,
  deleteMaintenanceWindow,
  getActiveMaintenanceWindow,
  getOpenIncident,
  getServerById,
  insertCheck,
  listChecks,
  listDueServers,
  listIncidents,
  listMaintenanceWindows,
  listMaintenanceWindowsDue,
  listServers,
  listUptimeAggregates,
  lockServer,
  requireTenantId,
  markMaintenanceNotified,
  softDeleteServer,
  summariseChecks,
  updateIncident,
  updateServer,
  upsertUptimeAggregate,
  writeAuditLog,
  type Database,
  type MaintenanceWindowRow,
  type MinecraftServerRow,
  type ServerCheckRow,
  type ServerIncidentRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type DispatchRequest, type EnqueueOutcome, type NotificationDispatcher } from "@guardian/notifications";
import {
  NotFoundError,
  ValidationError,
  formatDuration,
  mapWithConcurrency,
  sanitizePlainText,
  type DiscordEmbed,
  type Logger,
} from "@guardian/shared";
import { DEFAULT_PORTS } from "./compatibility.js";
import { pingJava } from "./protocol/java.js";
import { PingError, type PingResult } from "./protocol/types.js";

export type { PingResult } from "./protocol/types.js";

const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const IPV6 = /^\[[0-9a-f:]+\]$/i;

export const CreateServerSchema = z.object({
  name: z.string().min(2).max(64),
  edition: z.enum(["java", "bedrock"]),
  address: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535).optional(),
  transport: z.enum(["auto", "tcp", "raknet", "nethernet"]).default("auto"),
  enabled: z.boolean().default(true),
  pollingIntervalSeconds: z.number().int().min(15).max(86_400).default(60),
  timeoutMs: z.number().int().min(500).max(30_000).default(5000),
  failuresBeforeOffline: z.number().int().min(1).max(20).default(2),
  successesBeforeOnline: z.number().int().min(1).max(20).default(1),
  /** Legacy single destination; used for every event that has no own channel. */
  notificationChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  notifyOnOffline: z.boolean().default(true),
  notifyOnRecovery: z.boolean().default(true),
  /** Per-event destinations. Null means "use the Minecraft category default". */
  offlineChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  recoveryChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  errorChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  maintenanceChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  notifyOnError: z.boolean().default(true),
  notifyOnMaintenance: z.boolean().default(true),
  notifyOnStatusUpdate: z.boolean().default(false),
});

export const UpdateServerSchema = CreateServerSchema.partial();

export const CreateMaintenanceWindowSchema = z
  .object({
    title: z.string().min(2).max(100),
    startsAt: z.date(),
    endsAt: z.date(),
    suppressNotifications: z.boolean().default(true),
  })
  .refine((value) => value.endsAt.getTime() > value.startsAt.getTime(), {
    message: "The maintenance window must end after it starts",
    path: ["endsAt"],
  });

export interface MonitorOptions {
  db: Database;
  /** Resolves the destination of every notification and records deliveries. */
  dispatcher: NotificationDispatcher;
  logger: Logger;
  /** Injected in tests. */
  ping?: (server: MinecraftServerRow) => Promise<PingResult>;
  now?: () => Date;
  concurrency?: number;
}

export interface CheckOutcome {
  server: MinecraftServerRow;
  check: ServerCheckRow;
  previousStatus: MinecraftServerRow["status"];
  status: MinecraftServerRow["status"];
  /** Set when the status changed from offline to online or the reverse. */
  transition: "none" | "went_offline" | "went_online" | "compatibility";
  maintenanceSuppressed: boolean;
  /** The open incident after this check, if the server is in an outage. */
  incidentId: string | null;
  /** Set when this check closed an outage. */
  recovery: { id: string; durationSeconds: number; recoverySeconds: number } | null;
}

/** An incident with the time it took to recover after it was detected. */
export interface IncidentView extends ServerIncidentRow {
  /** Seconds between detection and resolution; null while the outage is open. */
  recoverySeconds: number | null;
}

export function toIncidentView(incident: ServerIncidentRow): IncidentView {
  const recoverySeconds = incident.resolvedAt
    ? Math.max(0, Math.round((incident.resolvedAt.getTime() - incident.detectedAt.getTime()) / 1000))
    : null;
  return { ...incident, recoverySeconds };
}

/**
 * Failures that mean "the monitor could not read a status", as opposed to
 * "the server did not answer". They are reported as monitoring errors and
 * never open an outage on their own.
 */
const MONITORING_ERROR_CODES = new Set(["dns", "protocol_error", "invalid_response", "status_disabled", "unsupported_protocol"]);

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "23505";
}

/**
 * Remote Minecraft monitoring.
 *
 * Only the Java Server List Ping over TCP is used. Legacy unsupported
 * editions are preserved but never monitored. No plugin, RCON, server login or Mojang/Microsoft account is
 * involved.
 *
 * The status of a server only ever changes as the result of a check that
 * actually ran. When the worker stops, `lastCheckAt` becomes stale and the
 * dashboard reports the data as stale; servers are never marked offline
 * because the worker is down.
 */
export class MinecraftMonitor {
  private readonly ping: (server: MinecraftServerRow) => Promise<PingResult>;
  private readonly now: () => Date;

  constructor(private readonly options: MonitorOptions) {
    this.ping = options.ping ?? defaultPing;
    this.now = options.now ?? (() => new Date());
  }

  /* --------------------------------- checks -------------------------------- */

  async checkServer(serverId: string): Promise<CheckOutcome | null> {
    const { db, logger } = this.options;
    const initial = await getServerById(db, serverId);
    if (!initial || initial.deletedAt || !initial.enabled || initial.edition !== "java") return null;
    const tenantId = await requireTenantId(db);
    if (!(await new EntitlementService(db).hasFeature(tenantId, "minecraft.monitoring"))) return null;

    const now = this.now();
    const maintenance = initial.maintenanceMode || (await getActiveMaintenanceWindow(db, initial.id, now)) !== null;

    let result: PingResult | null = null;
    let error: PingError | null = null;
    try {
      result = await this.ping(initial);
    } catch (caught) {
      error =
        caught instanceof PingError
          ? caught
          : new PingError("network", caught instanceof Error ? caught.message : "Unknown ping failure", { cause: caught });
    }

    // The entitlement can be revoked while the network request is in flight.
    if (!(await new EntitlementService(db).hasFeature(tenantId, "minecraft.monitoring"))) return null;

    // The check row, the status change, the incident and the notification are
    // one unit: either all of them are stored, or none is. The row lock makes
    // two checks of the same server run one after the other.
    const outcome = await db.transaction(async (tx) => {
      await lockServer(tx, serverId);
      const server = await getServerById(tx, serverId);
      if (!server || server.deletedAt || !server.enabled || server.edition !== "java" ||
        server.address !== initial.address || server.port !== initial.port || server.transport !== initial.transport) return null;

      const check = await insertCheck(tx, {
        serverId: server.id,
        checkedAt: now,
        online: result !== null,
        latencyMs: result?.latencyMs ?? null,
        playersOnline: result?.playersOnline ?? null,
        playersMax: result?.playersMax ?? null,
        version: result?.version ?? null,
        protocol: result?.protocol ?? null,
        motd: result?.motd ?? null,
        favicon: result?.favicon ?? null,
        transportUsed: result?.transportUsed ?? null,
        errorCode: error?.code ?? null,
        errorMessage: error ? error.message.slice(0, 500) : null,
      });
      const deliveries: string[] = [];
      const previousStatus = server.status;
      let status = server.status;
      let transition: CheckOutcome["transition"] = "none";
      let incidentId: string | null = null;
      let recovery: CheckOutcome["recovery"] = null;

      if (result) {
        const successes = server.consecutiveSuccesses + 1;
        // An outage stays open until the configured number of consecutive
        // successes has been seen; only then is the server online again.
        const recovered = server.status !== "online" && successes >= Math.max(1, server.successesBeforeOnline);
        status = server.status === "online" || recovered ? "online" : server.status;
        if (recovered) transition = "went_online";

        const open = await getOpenIncident(tx, server.id);
        if (recovered && open) {
          const durationSeconds = Math.max(0, Math.round((now.getTime() - open.startedAt.getTime()) / 1000));
          const recoverySeconds = Math.max(0, Math.round((now.getTime() - open.detectedAt.getTime()) / 1000));
          const key = `recovery:${open.id}`;
          let notified = false;
          if (!maintenance && server.notifyOnRecovery) {
            const reserved = await this.reserve(
              tx,
              {
                category: "minecraft.recovery",
                kind: "minecraft.recovery",
                dedupeKey: key,
                subject: server.name,
                channelOverride: server.recoveryChannelId ?? server.notificationChannelId,
                payload: { embeds: [this.recoveryEmbed(server, durationSeconds)] },
              },
              deliveries,
            );
            notified = reserved;
          }
          await updateIncident(tx, open.id, {
            status: "resolved",
            resolvedAt: now,
            durationSeconds,
            recoveryNotificationKey: notified ? key : null,
          });
          recovery = { id: open.id, durationSeconds, recoverySeconds };
        }
        incidentId = recovered ? null : (open?.id ?? null);

        const updated = await updateServer(tx, server.id, {
          status,
          consecutiveFailures: 0,
          consecutiveSuccesses: successes,
          lastCheckAt: now,
          lastSuccessAt: now,
          lastLatencyMs: result.latencyMs,
          lastPlayersOnline: result.playersOnline,
          lastPlayersMax: result.playersMax,
          lastVersion: result.version,
          lastProtocol: result.protocol,
          lastMotd: result.motd,
          lastFavicon: result.favicon,
          lastErrorCode: null,
          lastErrorMessage: null,
          currentIncidentId: incidentId,
        });
        if (!updated) throw new NotFoundError("Server disappeared during the check");
        return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance, incidentId, recovery, deliveries };
      }

      // The check failed.
      const failures = server.consecutiveFailures + 1;
      const code = error?.code ?? "network";
      const message = error?.message ?? "No response";

      if (code === "unsupported_protocol") {
        // The server answered, but not in a protocol this monitor can read.
        // It is reachable, so it must not be reported as offline.
        status = "unknown";
        transition = "compatibility";
        const open = await getOpenIncident(tx, server.id);
        incidentId = open?.id ?? null;
        if (!maintenance && server.notifyOnError) {
          await this.reserve(
            tx,
            {
              category: "minecraft.error",
              kind: "minecraft.compatibility",
              dedupeKey: `compat:${server.id}:${this.day(now)}`,
              subject: server.name,
              channelOverride: server.errorChannelId ?? server.notificationChannelId,
              payload: { embeds: [this.compatibilityEmbed(server, message)] },
            },
            deliveries,
          );
        }
        const updated = await updateServer(tx, server.id, {
          status,
          consecutiveFailures: failures,
          consecutiveSuccesses: 0,
          lastCheckAt: now,
          lastFailureAt: now,
          lastErrorCode: code,
          lastErrorMessage: message.slice(0, 500),
        });
        if (!updated) throw new NotFoundError("Server disappeared during the check");
        return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance, incidentId, recovery, deliveries };
      }

      if (failures >= Math.max(1, server.failuresBeforeOffline)) {
        status = "offline";
        if (previousStatus !== "offline") transition = "went_offline";
      }

      let incident: ServerIncidentRow | null = null;
      let opened = false;
      if (status === "offline") {
        incident = await getOpenIncident(tx, server.id);
        if (!incident) {
          try {
            incident = await createIncident(tx, {
              serverId: server.id,
              startedAt: server.lastSuccessAt ?? server.lastCheckAt ?? now,
              detectedAt: now,
              lastSuccessAt: server.lastSuccessAt,
              lastKnownPlayers: server.lastPlayersOnline,
              failureReason: `${code}: ${message}`.slice(0, 500),
              maintenanceSuppressed: maintenance,
            });
            opened = true;
          } catch (caught) {
            // Another check opened the outage first; adopt it instead of
            // failing, and do not announce it a second time.
            if (!isUniqueViolation(caught)) throw caught;
            incident = await getOpenIncident(tx, server.id);
          }
        }
        incidentId = incident?.id ?? null;
        // One offline notification per incident. It is reserved in this
        // transaction, so the incident and its notification commit together.
        if (incident && incident.offlineNotificationKey === null && !maintenance && server.notifyOnOffline) {
          const key = `offline:${incident.id}`;
          const reserved = await this.reserve(
            tx,
            {
              category: "minecraft.offline",
              kind: "minecraft.offline",
              dedupeKey: key,
              subject: server.name,
              channelOverride: server.offlineChannelId ?? server.notificationChannelId,
              payload: { embeds: [this.offlineEmbed(server, message)] },
            },
            deliveries,
          );
          if (reserved) await updateIncident(tx, incident.id, { offlineNotificationKey: key });
        }
      }

      if (MONITORING_ERROR_CODES.has(code) && !maintenance && server.notifyOnError) {
        await this.reserve(
          tx,
          {
            category: "minecraft.error",
            kind: "minecraft.error",
            dedupeKey: `error:${server.id}:${code}:${this.day(now)}`,
            subject: server.name,
            channelOverride: server.errorChannelId ?? server.notificationChannelId,
            payload: { embeds: [this.errorEmbed(server, code, message)] },
          },
          deliveries,
        );
      }

      const updated = await updateServer(tx, server.id, {
        status,
        consecutiveFailures: failures,
        consecutiveSuccesses: 0,
        lastCheckAt: now,
        lastFailureAt: now,
        lastErrorCode: code,
        lastErrorMessage: message.slice(0, 500),
        currentIncidentId: incidentId,
      });
      if (!updated) throw new NotFoundError("Server disappeared during the check");
      return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance, incidentId, recovery, deliveries, opened };
    });
    if (!outcome) return null;

    // The transaction has committed; now try to deliver. A failure here leaves
    // the notification pending for the retry worker.
    for (const id of outcome.deliveries) {
      await this.options.dispatcher.deliver(id).catch((caught: unknown) => logger.error({ err: caught, serverId, deliveryId: id }, "notification delivery failed"));
    }
    if (outcome.transition === "went_offline") {
      logger.warn({ serverId, errorCode: outcome.check.errorCode, failures: outcome.server.consecutiveFailures }, "minecraft server went offline");
    }
    const { deliveries: _deliveries, opened: _opened, ...rest } = outcome;
    return rest;
  }

  /** Checks every enabled server that is due. */
  async checkDueServers(): Promise<CheckOutcome[]> {
    const { db, logger } = this.options;
    const now = this.now();
    const servers = await listDueServers(db, now);
    const due = servers.filter((server) => isDue(server, now));
    const outcomes = await mapWithConcurrency(due, this.options.concurrency ?? 4, async (server) => {
      try {
        return await this.checkServer(server.id);
      } catch (caught) {
        logger.error({ err: caught, serverId: server.id }, "server check failed");
        return null;
      }
    });
    return outcomes.filter((outcome): outcome is CheckOutcome => outcome !== null);
  }

  /* ------------------------------ notifications ---------------------------- */

  /**
   * Reserves a notification in the current transaction and queues it for
   * delivery after the commit. Returns true when a delivery row exists, so
   * the caller can record the incident's notification key.
   */
  private async reserve(
    tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
    request: DispatchRequest,
    deliveries: string[],
  ): Promise<boolean> {
    let outcome: EnqueueOutcome;
    try {
      outcome = await this.options.dispatcher.enqueue(request, tx);
    } catch (error) {
      this.options.logger.error({ err: error, category: request.category, dedupeKey: request.dedupeKey }, "reserving a notification failed");
      return false;
    }
    if (outcome.status === "queued") deliveries.push(outcome.id);
    return outcome.status === "queued" || outcome.status === "deduplicated";
  }

  private day(now: Date): string {
    return now.toISOString().slice(0, 10);
  }

  private offlineEmbed(server: MinecraftServerRow, reason: string): DiscordEmbed {
    return buildEmbed({
      title: `${server.name} is offline`,
      description: `\`${server.address}:${server.port}\` did not answer ${server.edition === "java" ? "the Java status ping" : "the Bedrock status ping"}.`,
      color: EMBED_COLORS.danger,
      fields: [{ name: "Reason", value: reason.slice(0, 1024) }],
    });
  }

  private recoveryEmbed(server: MinecraftServerRow, durationSeconds: number): DiscordEmbed {
    return buildEmbed({
      title: `${server.name} is back online`,
      description: `\`${server.address}:${server.port}\` answered again after ${formatDuration(durationSeconds * 1000)}.`,
      color: EMBED_COLORS.success,
      fields: [
        { name: "Players", value: `${server.lastPlayersOnline ?? "?"} / ${server.lastPlayersMax ?? "?"}`, inline: true },
        { name: "Latency", value: server.lastLatencyMs != null ? `${server.lastLatencyMs} ms` : "unknown", inline: true },
      ],
    });
  }

  private compatibilityEmbed(server: MinecraftServerRow, message: string): DiscordEmbed {
    return buildEmbed({
      title: `${server.name} cannot be monitored with the configured protocol`,
      description: message.slice(0, 4096),
      color: EMBED_COLORS.warning,
      fields: [
        { name: "Edition", value: server.edition, inline: true },
        { name: "Transport", value: server.transport, inline: true },
      ],
    });
  }

  private errorEmbed(server: MinecraftServerRow, code: string, message: string): DiscordEmbed {
    return buildEmbed({
      title: `${server.name}: monitoring error`,
      description: "The server answered, but the response could not be read as a status.",
      color: EMBED_COLORS.warning,
      fields: [
        { name: "Error", value: `\`${code}\``, inline: true },
        { name: "Detail", value: message.slice(0, 1024) },
      ],
    });
  }

  /**
   * Announces maintenance windows that have started or ended. Each notice is
   * recorded once per window, so running this repeatedly never duplicates it.
   */
  async announceMaintenance(now = this.now()): Promise<{ started: number; ended: number; skipped: number }> {
    const { db } = this.options;
    const windows = await listMaintenanceWindowsDue(db, now);
    const result = { started: 0, ended: 0, skipped: 0 };

    const announce = async (window: MaintenanceWindowRow, phase: "started" | "ended"): Promise<void> => {
      const server = await getServerById(db, window.serverId);
      const alreadyDone = phase === "started" ? window.startedNotifiedAt !== null : window.endedNotifiedAt !== null;
      if (alreadyDone) return;
      if (!server || server.deletedAt || !server.notifyOnMaintenance) {
        // Nothing to announce for this window; stop evaluating it.
        await markMaintenanceNotified(db, window.id, phase, now);
        result.skipped += 1;
        return;
      }
      const outcome = await this.options.dispatcher.dispatch({
        category: "minecraft.maintenance",
        kind: `minecraft.maintenance.${phase}`,
        dedupeKey: `maintenance:${phase}:${window.id}`,
        subject: server.name,
        channelOverride: server.maintenanceChannelId ?? server.notificationChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${server.name}: maintenance ${phase}`,
              description:
                phase === "started"
                  ? `**${window.title}** has started. Status alerts are paused until it ends.`
                  : `**${window.title}** has ended. Monitoring is active again.`,
              color: phase === "started" ? EMBED_COLORS.warning : EMBED_COLORS.success,
              fields: [
                { name: "Starts", value: `<t:${Math.floor(window.startsAt.getTime() / 1000)}:F>`, inline: true },
                { name: "Ends", value: `<t:${Math.floor(window.endsAt.getTime() / 1000)}:F>`, inline: true },
              ],
            }),
          ],
        },
      });
      if (outcome.status === "queued" || outcome.status === "sent" || outcome.status === "deduplicated") {
        await markMaintenanceNotified(db, window.id, phase, now);
        result[phase] += 1;
      } else {
        // Disabled or without a destination: try again on the next run.
        result.skipped += 1;
      }
    };

    for (const window of windows) {
      try {
        await announce(window, "started");
        await announce(window, "ended");
      } catch (error) {
        this.options.logger.error({ err: error, windowId: window.id }, "maintenance announcement failed");
      }
    }
    return result;
  }

  /**
   * Daily status summary for servers that opted in. The de-duplication key
   * contains the date, so running this more often than once a day sends one
   * summary per server per day.
   */
  async sendStatusUpdates(now = this.now()): Promise<number> {
    const { db } = this.options;
    const { items } = await listServers(db, { enabledOnly: true, page: 1, pageSize: 500 });
    let sent = 0;
    for (const server of items) {
      if (!server.notifyOnStatusUpdate || server.maintenanceMode) continue;
      const since = new Date(now.getTime() - 86_400_000);
      const [summary, incidents] = await Promise.all([
        summariseChecks(db, server.id, since),
        listIncidents(db, { serverId: server.id, from: since, page: 1, pageSize: 100 }),
      ]);
      if (summary.totalChecks === 0) continue;
      const outcome = await this.options.dispatcher.dispatch({
        category: "minecraft.status_update",
        kind: "minecraft.status_update",
        dedupeKey: `status:${server.id}:${this.day(now)}`,
        subject: server.name,
        channelOverride: server.offlineChannelId ?? server.notificationChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${server.name}: status update`,
              description: `Status in the last 24 hours: **${server.status}**`,
              color: server.status === "online" ? EMBED_COLORS.success : server.status === "offline" ? EMBED_COLORS.danger : EMBED_COLORS.neutral,
              fields: [
                { name: "Uptime", value: summary.uptimePercent === null ? "unknown" : `${summary.uptimePercent}%`, inline: true },
                { name: "Outages", value: String(incidents.total), inline: true },
                { name: "Average latency", value: summary.avgLatencyMs === null ? "unknown" : `${summary.avgLatencyMs} ms`, inline: true },
                { name: "Peak players", value: summary.maxPlayers === null ? "unknown" : String(summary.maxPlayers), inline: true },
                { name: "Players now", value: `${server.lastPlayersOnline ?? "?"} / ${server.lastPlayersMax ?? "?"}`, inline: true },
              ],
            }),
          ],
        },
      });
      if (outcome.status === "sent" || outcome.status === "queued" || outcome.status === "deduplicated") sent += 1;
    }
    return sent;
  }

  /* ---------------------------------- CRUD --------------------------------- */

  async createServer(input: unknown, actorId: string): Promise<MinecraftServerRow> {
    const parsed = CreateServerSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError("Invalid server", parsed.error.issues);
    const value = parsed.data;
    if (value.edition !== "java") throw new ValidationError("Only Minecraft Java Edition is supported");
    if (!HOSTNAME.test(value.address) && !IPV6.test(value.address)) {
      throw new ValidationError("Address must be a hostname or IP address without a scheme or path");
    }
    if (value.edition === "java" && !["auto", "tcp"].includes(value.transport)) {
      throw new ValidationError("Java servers support the tcp transport only");
    }
    const tenantId = await requireTenantId(this.options.db);
    return this.options.db.transaction(async (tx) => {
      // Serialises quota checks and inserts for this tenant across dashboard,
      // bot and worker processes, not just within a single Node.js instance.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenantId}, 0))`);
      await new EntitlementService(tx).assertCanAddMinecraftServer(tenantId);
      const server = await createServer(tx, {
        ...value,
        name: sanitizePlainText(value.name, 64),
        port: value.port ?? DEFAULT_PORTS.java,
        createdBy: actorId,
      });
      await writeAuditLog(tx, {
        actorId,
        actorType: "discord_user",
        action: "minecraft.server_created",
        targetType: "minecraft_server",
        targetId: server.id,
        result: "success",
        metadata: { name: server.name, edition: server.edition, address: server.address, port: server.port, transport: server.transport },
      });
      return server;
    });
  }

  async updateServer(id: string, input: unknown, actorId: string): Promise<MinecraftServerRow> {
    const parsed = UpdateServerSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError("Invalid server", parsed.error.issues);
    const existing = await getServerById(this.options.db, id);
    if (!existing || existing.deletedAt) throw new NotFoundError("Server not found");
    const patch = parsed.data;
    if (patch.address !== undefined && !HOSTNAME.test(patch.address) && !IPV6.test(patch.address)) {
      throw new ValidationError("Address must be a hostname or IP address without a scheme or path");
    }
    const edition = patch.edition ?? existing.edition;
    const transport = patch.transport ?? existing.transport;
    if (edition === "java" && !["auto", "tcp"].includes(transport)) {
      throw new ValidationError("Java servers support the tcp transport only");
    }
    if (edition !== "java" && (patch.edition !== undefined || patch.enabled === true)) {
      throw new ValidationError("Only Minecraft Java Edition can be monitored");
    }
    // Changing the address resets the observed status; the next check decides.
    const addressChanged =
      (patch.address !== undefined && patch.address !== existing.address) ||
      (patch.port !== undefined && patch.port !== existing.port) ||
      (patch.edition !== undefined && patch.edition !== existing.edition) ||
      (patch.transport !== undefined && patch.transport !== existing.transport);
    const updated = await this.options.db.transaction(async (tx) => {
      await lockServer(tx, id);
      if (addressChanged) {
        // The old address is no longer monitored. Close its outage without a
        // recovery notice, so the new address can never produce a false
        // "back online" for an outage that belonged to the old one.
        const open = await getOpenIncident(tx, id);
        if (open) {
          const now = this.now();
          await updateIncident(tx, open.id, {
            status: "resolved",
            resolvedAt: now,
            durationSeconds: Math.max(0, Math.round((now.getTime() - open.startedAt.getTime()) / 1000)),
            recoveryNotificationKey: null,
          });
        }
      }
      return updateServer(tx, id, {
        ...patch,
        ...(patch.name !== undefined ? { name: sanitizePlainText(patch.name, 64) } : {}),
        ...(addressChanged
          ? { status: "unknown", consecutiveFailures: 0, consecutiveSuccesses: 0, currentIncidentId: null, lastErrorCode: null, lastErrorMessage: null }
          : {}),
      });
    });
    if (!updated) throw new NotFoundError("Server not found");
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "minecraft.server_updated",
      targetType: "minecraft_server",
      targetId: id,
      result: "success",
      metadata: { changedKeys: Object.keys(patch) },
    });
    return updated;
  }

  async deleteServer(id: string, actorId: string): Promise<void> {
    const existing = await getServerById(this.options.db, id);
    if (!existing || existing.deletedAt) throw new NotFoundError("Server not found");
    await softDeleteServer(this.options.db, id);
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "minecraft.server_deleted",
      targetType: "minecraft_server",
      targetId: id,
      result: "success",
      metadata: { name: existing.name },
    });
  }

  async getServer(id: string) {
    const server = await getServerById(this.options.db, id);
    if (!server || server.deletedAt) throw new NotFoundError("Server not found");
    const [summary, openIncident, maintenance] = await Promise.all([
      summariseChecks(this.options.db, id, new Date(this.now().getTime() - 30 * 86_400_000)),
      getOpenIncident(this.options.db, id),
      getActiveMaintenanceWindow(this.options.db, id, this.now()),
    ]);
    return { server, summary30d: summary, openIncident, maintenanceWindow: maintenance, stale: isStale(server, this.now()) };
  }

  listServers(filters: Parameters<typeof listServers>[1] = { page: 1, pageSize: 50 }) {
    return listServers(this.options.db, filters);
  }

  listChecks(filters: Parameters<typeof listChecks>[1]) {
    return listChecks(this.options.db, filters);
  }

  async listIncidents(filters: Parameters<typeof listIncidents>[1]): Promise<{ items: IncidentView[]; total: number }> {
    const { items, total } = await listIncidents(this.options.db, filters);
    return { items: items.map(toIncidentView), total };
  }

  listUptime(filters: Parameters<typeof listUptimeAggregates>[1]) {
    return listUptimeAggregates(this.options.db, filters);
  }

  async createMaintenanceWindow(serverId: string, input: unknown, actorId: string) {
    const parsed = CreateMaintenanceWindowSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError("Invalid maintenance window", parsed.error.issues);
    const server = await getServerById(this.options.db, serverId);
    if (!server || server.deletedAt) throw new NotFoundError("Server not found");
    const window = await createMaintenanceWindow(this.options.db, {
      serverId,
      title: sanitizePlainText(parsed.data.title, 100),
      startsAt: parsed.data.startsAt,
      endsAt: parsed.data.endsAt,
      suppressNotifications: parsed.data.suppressNotifications,
      createdBy: actorId,
    });
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "minecraft.maintenance_created",
      targetType: "minecraft_server",
      targetId: serverId,
      result: "success",
      metadata: { windowId: window.id, startsAt: window.startsAt.toISOString(), endsAt: window.endsAt.toISOString() },
    });
    // A window that starts later is announced now; one that is already
    // running is announced by announceMaintenance().
    if (server.notifyOnMaintenance && window.startsAt.getTime() > this.now().getTime()) {
      await this.options.dispatcher
        .dispatch({
          category: "minecraft.maintenance",
          kind: "minecraft.maintenance.scheduled",
          dedupeKey: `maintenance:scheduled:${window.id}`,
          subject: server.name,
          channelOverride: server.maintenanceChannelId ?? server.notificationChannelId,
          payload: {
            embeds: [
              buildEmbed({
                title: `${server.name}: maintenance scheduled`,
                description: `**${window.title}** is scheduled. Status alerts are paused while it runs.`,
                color: EMBED_COLORS.info,
                fields: [
                  { name: "Starts", value: `<t:${Math.floor(window.startsAt.getTime() / 1000)}:F>`, inline: true },
                  { name: "Ends", value: `<t:${Math.floor(window.endsAt.getTime() / 1000)}:F>`, inline: true },
                ],
              }),
            ],
          },
        })
        .catch((error: unknown) => this.options.logger.error({ err: error, windowId: window.id }, "maintenance notice failed"));
    }
    return window;
  }

  listMaintenanceWindows(filters: Parameters<typeof listMaintenanceWindows>[1]) {
    return listMaintenanceWindows(this.options.db, filters);
  }

  async deleteMaintenanceWindow(id: string, actorId: string): Promise<void> {
    const deleted = await deleteMaintenanceWindow(this.options.db, id);
    if (!deleted) throw new NotFoundError("Maintenance window not found");
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "minecraft.maintenance_deleted",
      targetType: "maintenance_window",
      targetId: id,
      result: "success",
    });
  }

  /* -------------------------------- roll-ups ------------------------------- */

  /** Recomputes one hourly or daily uptime bucket from the raw checks. */
  async rollUp(serverId: string, granularity: "hourly" | "daily", bucketStart: Date): Promise<void> {
    const bucketMs = granularity === "hourly" ? 3_600_000 : 86_400_000;
    const end = new Date(bucketStart.getTime() + bucketMs);
    const { items } = await listChecks(this.options.db, { serverId, from: bucketStart, to: new Date(end.getTime() - 1), page: 1, pageSize: 10_000 });
    if (items.length === 0) return;
    const online = items.filter((item) => item.online);
    const latencies = online.map((item) => item.latencyMs).filter((value): value is number => value !== null);
    const failed = items.length - online.length;
    await upsertUptimeAggregate(this.options.db, {
      serverId,
      granularity,
      bucketStart,
      totalChecks: items.length,
      successfulChecks: online.length,
      uptimePercent: Math.round((online.length / items.length) * 10_000) / 100,
      avgLatencyMs: latencies.length > 0 ? Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length) : null,
      minLatencyMs: latencies.length > 0 ? Math.min(...latencies) : null,
      maxLatencyMs: latencies.length > 0 ? Math.max(...latencies) : null,
      maxPlayers: online.reduce<number | null>((max, item) => (item.playersOnline != null && (max === null || item.playersOnline > max) ? item.playersOnline : max), null),
      // Failed checks are spaced by the polling interval.
      downtimeSeconds: failed * Math.round(bucketMs / Math.max(1, items.length)),
    });
  }

  async pruneHistory(retentionDays: number): Promise<number> {
    const cutoff = new Date(this.now().getTime() - retentionDays * 86_400_000);
    return deleteChecksOlderThan(this.options.db, cutoff);
  }
}

/** True when a server has never been checked or its polling interval has passed. */
export function isDue(server: Pick<MinecraftServerRow, "lastCheckAt" | "pollingIntervalSeconds">, now = new Date()): boolean {
  if (!server.lastCheckAt) return true;
  return now.getTime() - server.lastCheckAt.getTime() >= server.pollingIntervalSeconds * 1000;
}

/**
 * True when the last check is older than three polling intervals (at least
 * five minutes). A stale server has an unknown current state; it is not
 * offline.
 */
export function isStale(server: Pick<MinecraftServerRow, "lastCheckAt" | "pollingIntervalSeconds">, now = new Date()): boolean {
  if (!server.lastCheckAt) return true;
  const threshold = Math.max(3 * server.pollingIntervalSeconds * 1000, 300_000);
  return now.getTime() - server.lastCheckAt.getTime() > threshold;
}

function defaultPing(server: MinecraftServerRow): Promise<PingResult> {
  if (server.edition !== "java") {
    throw new PingError("unsupported_protocol", "Only Minecraft Java Edition is supported");
  }
  return pingJava({ host: server.address, port: server.port, timeoutMs: server.timeoutMs, srv: server.transport === "auto" });
}
