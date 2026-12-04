import { z } from "zod";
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
  listServers,
  listUptimeAggregates,
  softDeleteServer,
  summariseChecks,
  updateIncident,
  updateServer,
  upsertUptimeAggregate,
  writeAuditLog,
  type Database,
  type MinecraftServerRow,
  type ServerCheckRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationService } from "@guardian/notifications";
import {
  NotFoundError,
  ValidationError,
  formatDuration,
  mapWithConcurrency,
  sanitizePlainText,
  type Logger,
} from "@guardian/shared";
import { DEFAULT_PORTS } from "./compatibility.js";
import { pingBedrock } from "./protocol/bedrock.js";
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
  notificationChannelId: z.union([z.string().regex(/^\d{17,20}$/), z.null()]).default(null),
  notifyOnOffline: z.boolean().default(true),
  notifyOnRecovery: z.boolean().default(true),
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
  notifications: NotificationService;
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
}

/**
 * Remote Minecraft monitoring.
 *
 * Only status protocols are used: the Java Server List Ping over TCP, the
 * Bedrock RakNet unconnected ping over UDP and the NetherNet HTTP capability
 * check. No plugin, RCON, server login or Mojang/Microsoft account is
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
    const server = await getServerById(db, serverId);
    if (!server || server.deletedAt || !server.enabled) return null;

    const now = this.now();
    const maintenance = server.maintenanceMode || (await getActiveMaintenanceWindow(db, server.id, now)) !== null;

    let result: PingResult | null = null;
    let error: PingError | null = null;
    try {
      result = await this.ping(server);
    } catch (caught) {
      error =
        caught instanceof PingError
          ? caught
          : new PingError("network", caught instanceof Error ? caught.message : "Unknown ping failure", { cause: caught });
    }

    const check = await insertCheck(db, {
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

    const previousStatus = server.status;
    let status = server.status;
    let transition: CheckOutcome["transition"] = "none";
    let incidentId: string | null = server.currentIncidentId;

    if (result) {
      const successes = server.consecutiveSuccesses + 1;
      const becameOnline = server.status !== "online" && successes >= server.successesBeforeOnline;
      status = server.status === "online" || becameOnline ? "online" : server.status;
      if (becameOnline) transition = "went_online";

      let resolved: { id: string; durationSeconds: number } | null = null;
      const updated = await db.transaction(async (tx) => {
        const open = await getOpenIncident(tx, server.id);
        if (open) {
          const durationSeconds = Math.max(0, Math.round((now.getTime() - open.startedAt.getTime()) / 1000));
          await updateIncident(tx, open.id, { status: "resolved", resolvedAt: now, durationSeconds });
          resolved = { id: open.id, durationSeconds };
        }
        return updateServer(tx, server.id, {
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
          currentIncidentId: null,
        });
      });
      // A recovery is only announced when an outage was actually recorded. The
      // first successful check of a new server is not a recovery.
      if (resolved && updated) await this.notifyRecovery(updated, resolved, maintenance);
      if (!updated) throw new NotFoundError("Server disappeared during the check");
      return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance };
    }

    // The check failed.
    const failures = server.consecutiveFailures + 1;
    const code = error?.code ?? "network";

    if (code === "unsupported_protocol") {
      // The server answered, but not in a protocol this monitor can read.
      // It is reachable, so it must not be reported as offline.
      status = "unknown";
      transition = "compatibility";
      const updated = await updateServer(db, server.id, {
        status,
        consecutiveFailures: failures,
        consecutiveSuccesses: 0,
        lastCheckAt: now,
        lastFailureAt: now,
        lastErrorCode: code,
        lastErrorMessage: error?.message.slice(0, 500) ?? null,
      });
      if (updated) await this.notifyCompatibility(updated, error?.message ?? "Unsupported protocol");
      if (!updated) throw new NotFoundError("Server disappeared during the check");
      return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance };
    }

    if (failures >= server.failuresBeforeOffline) {
      status = "offline";
      if (previousStatus !== "offline") transition = "went_offline";
    }

    const updated = await db.transaction(async (tx) => {
      let open = await getOpenIncident(tx, server.id);
      if (status === "offline" && !open) {
        open = await createIncident(tx, {
          serverId: server.id,
          startedAt: server.lastSuccessAt ?? server.lastCheckAt ?? now,
          detectedAt: now,
          lastSuccessAt: server.lastSuccessAt,
          lastKnownPlayers: server.lastPlayersOnline,
          failureReason: `${code}: ${error?.message ?? "no response"}`.slice(0, 500),
          maintenanceSuppressed: maintenance,
        });
        incidentId = open.id;
      }
      return updateServer(tx, server.id, {
        status,
        consecutiveFailures: failures,
        consecutiveSuccesses: 0,
        lastCheckAt: now,
        lastFailureAt: now,
        lastErrorCode: code,
        lastErrorMessage: error?.message.slice(0, 500) ?? null,
        currentIncidentId: status === "offline" ? incidentId : null,
      });
    });
    if (!updated) throw new NotFoundError("Server disappeared during the check");

    if (transition === "went_offline" && incidentId) {
      logger.warn({ serverId: server.id, code, failures }, "minecraft server went offline");
      await this.notifyOffline(updated, incidentId, error?.message ?? "No response", maintenance);
    }
    return { server: updated, check, previousStatus, status, transition, maintenanceSuppressed: maintenance };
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

  private async notifyOffline(server: MinecraftServerRow, incidentId: string, reason: string, suppressed: boolean): Promise<void> {
    if (suppressed || !server.notificationChannelId || !server.notifyOnOffline) return;
    await this.options.notifications
      .send({
        kind: "minecraft.offline",
        dedupeKey: `offline:${incidentId}`,
        channelId: server.notificationChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${server.name} is offline`,
              description: `\`${server.address}:${server.port}\` did not answer ${server.edition === "java" ? "the Java status ping" : "the Bedrock status ping"}.`,
              color: EMBED_COLORS.danger,
              fields: [{ name: "Reason", value: reason.slice(0, 1024) }],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.error({ err: error, serverId: server.id }, "offline notification failed"));
  }

  private async notifyRecovery(
    server: MinecraftServerRow,
    incident: { id: string; durationSeconds: number },
    suppressed: boolean,
  ): Promise<void> {
    if (suppressed || !server.notificationChannelId || !server.notifyOnRecovery) return;
    const downtime = formatDuration(incident.durationSeconds * 1000);
    await this.options.notifications
      .send({
        kind: "minecraft.recovery",
        dedupeKey: `recovery:${incident.id}`,
        channelId: server.notificationChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${server.name} is back online`,
              description: `\`${server.address}:${server.port}\` answered again after ${downtime}.`,
              color: EMBED_COLORS.success,
              fields: [
                { name: "Players", value: `${server.lastPlayersOnline ?? "?"} / ${server.lastPlayersMax ?? "?"}`, inline: true },
                { name: "Latency", value: server.lastLatencyMs != null ? `${server.lastLatencyMs} ms` : "unknown", inline: true },
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.error({ err: error, serverId: server.id }, "recovery notification failed"));
  }

  private async notifyCompatibility(server: MinecraftServerRow, message: string): Promise<void> {
    if (!server.notificationChannelId) return;
    const day = this.now().toISOString().slice(0, 10);
    await this.options.notifications
      .send({
        kind: "minecraft.compatibility",
        dedupeKey: `compat:${server.id}:${day}`,
        channelId: server.notificationChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${server.name} cannot be monitored with the configured protocol`,
              description: message.slice(0, 4096),
              color: EMBED_COLORS.warning,
              fields: [
                { name: "Edition", value: server.edition, inline: true },
                { name: "Transport", value: server.transport, inline: true },
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.error({ err: error, serverId: server.id }, "compatibility notification failed"));
  }

  /* ---------------------------------- CRUD --------------------------------- */

  async createServer(input: unknown, actorId: string): Promise<MinecraftServerRow> {
    const parsed = CreateServerSchema.safeParse(input);
    if (!parsed.success) throw new ValidationError("Invalid server", parsed.error.issues);
    const value = parsed.data;
    if (!HOSTNAME.test(value.address) && !IPV6.test(value.address)) {
      throw new ValidationError("Address must be a hostname or IP address without a scheme or path");
    }
    if (value.edition === "java" && !["auto", "tcp"].includes(value.transport)) {
      throw new ValidationError("Java servers support the tcp transport only");
    }
    if (value.edition === "bedrock" && value.transport === "tcp") {
      throw new ValidationError("Bedrock servers support the auto, raknet and nethernet transports");
    }
    const server = await createServer(this.options.db, {
      ...value,
      name: sanitizePlainText(value.name, 64),
      port: value.port ?? DEFAULT_PORTS[value.edition],
      createdBy: actorId,
    });
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "minecraft.server_created",
      targetType: "minecraft_server",
      targetId: server.id,
      result: "success",
      metadata: { name: server.name, edition: server.edition, address: server.address, port: server.port, transport: server.transport },
    });
    return server;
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
    if (edition === "bedrock" && transport === "tcp") {
      throw new ValidationError("Bedrock servers support the auto, raknet and nethernet transports");
    }
    // Changing the address resets the observed status; the next check decides.
    const addressChanged =
      (patch.address !== undefined && patch.address !== existing.address) ||
      (patch.port !== undefined && patch.port !== existing.port) ||
      (patch.edition !== undefined && patch.edition !== existing.edition) ||
      (patch.transport !== undefined && patch.transport !== existing.transport);
    const updated = await updateServer(this.options.db, id, {
      ...patch,
      ...(patch.name !== undefined ? { name: sanitizePlainText(patch.name, 64) } : {}),
      ...(addressChanged
        ? { status: "unknown", consecutiveFailures: 0, consecutiveSuccesses: 0, currentIncidentId: null, lastErrorCode: null, lastErrorMessage: null }
        : {}),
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

  listIncidents(filters: Parameters<typeof listIncidents>[1]) {
    return listIncidents(this.options.db, filters);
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
  const options = { host: server.address, port: server.port, timeoutMs: server.timeoutMs };
  if (server.edition === "java") {
    return pingJava({ ...options, srv: server.transport === "auto" });
  }
  const transport = server.transport === "tcp" ? "auto" : server.transport;
  return pingBedrock({ ...options, transport });
}
