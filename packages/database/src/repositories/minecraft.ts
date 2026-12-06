import { and, asc, count, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../client.js";
import {
  maintenanceWindows,
  minecraftServers,
  serverChecks,
  serverIncidents,
  uptimeAggregates,
} from "../schema/minecraft.js";
import { tenants } from "../schema/tenant.js";
import { requireTenantId } from "../tenant-scope.js";

export type MinecraftServerRow = typeof minecraftServers.$inferSelect;
export type ServerCheckRow = typeof serverChecks.$inferSelect;
export type ServerIncidentRow = typeof serverIncidents.$inferSelect;
export type MaintenanceWindowRow = typeof maintenanceWindows.$inferSelect;
export type UptimeAggregateRow = typeof uptimeAggregates.$inferSelect;

export type ServerEdition = MinecraftServerRow["edition"];
export type ServerTransport = MinecraftServerRow["transport"];
export type ServerStatus = MinecraftServerRow["status"];

/* -------------------------------------------------------------------------- */
/* Servers                                                                     */
/* -------------------------------------------------------------------------- */

export interface CreateServerInput {
  name: string;
  edition: ServerEdition;
  address: string;
  port: number;
  transport?: ServerTransport;
  enabled?: boolean;
  pollingIntervalSeconds?: number;
  timeoutMs?: number;
  failuresBeforeOffline?: number;
  successesBeforeOnline?: number;
  notificationChannelId?: string | null;
  notifyOnOffline?: boolean;
  notifyOnRecovery?: boolean;
  offlineChannelId?: string | null;
  recoveryChannelId?: string | null;
  errorChannelId?: string | null;
  maintenanceChannelId?: string | null;
  notifyOnError?: boolean;
  notifyOnMaintenance?: boolean;
  notifyOnStatusUpdate?: boolean;
  createdBy: string;
}

export async function createServer(db: DbExecutor, input: CreateServerInput): Promise<MinecraftServerRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(minecraftServers)
    .values({
      tenantId,
      name: input.name,
      edition: input.edition,
      address: input.address,
      port: input.port,
      transport: input.transport ?? "auto",
      enabled: input.enabled ?? true,
      pollingIntervalSeconds: input.pollingIntervalSeconds ?? 60,
      timeoutMs: input.timeoutMs ?? 5000,
      failuresBeforeOffline: input.failuresBeforeOffline ?? 2,
      successesBeforeOnline: input.successesBeforeOnline ?? 1,
      notificationChannelId: input.notificationChannelId ?? null,
      notifyOnOffline: input.notifyOnOffline ?? true,
      notifyOnRecovery: input.notifyOnRecovery ?? true,
      offlineChannelId: input.offlineChannelId ?? null,
      recoveryChannelId: input.recoveryChannelId ?? null,
      errorChannelId: input.errorChannelId ?? null,
      maintenanceChannelId: input.maintenanceChannelId ?? null,
      notifyOnError: input.notifyOnError ?? true,
      notifyOnMaintenance: input.notifyOnMaintenance ?? true,
      notifyOnStatusUpdate: input.notifyOnStatusUpdate ?? false,
      createdBy: input.createdBy,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createServer returned no row");
  return row;
}

/** Resolves legacy worker queue payloads through a minimal worker-only capability. */
export async function getServerTenantScope(
  db: DbExecutor,
  serverId: string,
): Promise<{ tenantId: string; guildId: string } | null> {
  const result = await db.execute(
    sql`SELECT * FROM guardian_private.resolve_worker_server_scope(${serverId}::uuid)`,
  );
  const rows = (result as unknown as { rows?: { tenant_id: string; guild_id: string }[] }).rows ?? [];
  const row = rows[0];
  return row ? { tenantId: row.tenant_id, guildId: row.guild_id } : null;
}

export async function getServerById(db: Database, id: string): Promise<MinecraftServerRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.minecraftServers.findFirst({
      where: and(eq(minecraftServers.id, id), eq(minecraftServers.tenantId, tenantId)),
    })) ?? null
  );
}

export async function listServers(
  db: Database,
  filters: { enabledOnly?: boolean; includeDeleted?: boolean; page: number; pageSize: number } = {
    page: 1,
    pageSize: 50,
  },
): Promise<{ items: MinecraftServerRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(minecraftServers.tenantId, tenantId)];
  if (filters.enabledOnly) conditions.push(eq(minecraftServers.enabled, true));
  if (!filters.includeDeleted) conditions.push(isNull(minecraftServers.deletedAt));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(minecraftServers)
      .where(where)
      .orderBy(asc(minecraftServers.name))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(minecraftServers).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/**
 * Servers that are enabled and due for a check at `now`, across every active
 * tenant. This is a system query: the dispatcher runs it in the platform scope
 * and re-enters each server's tenant scope before acting on it.
 */
export async function listDueServers(db: Database, now = new Date()): Promise<MinecraftServerRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select({ server: minecraftServers })
    .from(minecraftServers)
    .innerJoin(tenants, eq(tenants.id, minecraftServers.tenantId))
    .where(
      and(
        eq(tenants.status, "active"),
        eq(minecraftServers.tenantId, tenantId),
        eq(minecraftServers.enabled, true),
        eq(minecraftServers.edition, "java"),
        isNull(minecraftServers.deletedAt),
        sql`(${minecraftServers.lastCheckAt} IS NULL OR ${minecraftServers.lastCheckAt} <= ${new Date(now.getTime() - 1000)})`,
      ),
    )
    .orderBy(asc(minecraftServers.name))
    .then((rows) => rows.map((row) => row.server));
}

export async function updateServer(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof minecraftServers.$inferInsert>,
): Promise<MinecraftServerRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(minecraftServers)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(minecraftServers.id, id), eq(minecraftServers.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function softDeleteServer(db: DbExecutor, id: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(minecraftServers)
    .set({ deletedAt: new Date(), enabled: false, updatedAt: new Date() })
    .where(
      and(
        eq(minecraftServers.id, id),
        eq(minecraftServers.tenantId, tenantId),
        isNull(minecraftServers.deletedAt),
      ),
    )
    .returning({ id: minecraftServers.id });
  return rows.length > 0;
}

/**
 * Takes a row lock on one server so that two checks of the same server can
 * never update its status, counters and incident at the same time. Must be
 * called inside a transaction.
 */
export async function lockServer(db: DbExecutor, id: string): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db.execute(
    sql`SELECT id FROM ${minecraftServers} WHERE ${minecraftServers.id} = ${id} AND ${minecraftServers.tenantId} = ${tenantId} FOR UPDATE`,
  );
}

/* -------------------------------------------------------------------------- */
/* Checks                                                                      */
/* -------------------------------------------------------------------------- */

export interface InsertCheckInput {
  serverId: string;
  checkedAt?: Date;
  online: boolean;
  latencyMs?: number | null;
  playersOnline?: number | null;
  playersMax?: number | null;
  version?: string | null;
  protocol?: number | null;
  motd?: string | null;
  favicon?: string | null;
  transportUsed?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export async function insertCheck(db: DbExecutor, input: InsertCheckInput): Promise<ServerCheckRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(serverChecks)
    .values({
      tenantId,
      serverId: input.serverId,
      checkedAt: input.checkedAt ?? new Date(),
      online: input.online,
      latencyMs: input.latencyMs ?? null,
      playersOnline: input.playersOnline ?? null,
      playersMax: input.playersMax ?? null,
      version: input.version ?? null,
      protocol: input.protocol ?? null,
      motd: input.motd ?? null,
      favicon: input.favicon ?? null,
      transportUsed: input.transportUsed ?? null,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("insertCheck returned no row");
  return row;
}

export async function listChecks(
  db: Database,
  filters: { serverId: string; from?: Date; to?: Date; page: number; pageSize: number },
): Promise<{ items: ServerCheckRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [
    eq(serverChecks.tenantId, tenantId),
    eq(serverChecks.serverId, filters.serverId),
  ];
  if (filters.from) conditions.push(gte(serverChecks.checkedAt, filters.from));
  if (filters.to) conditions.push(lte(serverChecks.checkedAt, filters.to));
  const where = and(...conditions);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(serverChecks)
      .where(where)
      .orderBy(desc(serverChecks.checkedAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(serverChecks).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/** Live uptime statistics computed from raw checks. */
export interface UptimeSummary {
  totalChecks: number;
  successfulChecks: number;
  uptimePercent: number | null;
  avgLatencyMs: number | null;
  minLatencyMs: number | null;
  maxLatencyMs: number | null;
  maxPlayers: number | null;
}

export async function summariseChecks(db: Database, serverId: string, since?: Date): Promise<UptimeSummary> {
  const tenantId = await requireTenantId(db);
  const where = since
    ? and(
        eq(serverChecks.tenantId, tenantId),
        eq(serverChecks.serverId, serverId),
        gte(serverChecks.checkedAt, since),
      )
    : and(eq(serverChecks.tenantId, tenantId), eq(serverChecks.serverId, serverId));
  const rows = await db
    .select({
      totalChecks: count(),
      successfulChecks: sql<number>`count(*) filter (where ${serverChecks.online})::int`,
      avgLatencyMs: sql<
        number | null
      >`round(avg(${serverChecks.latencyMs}) filter (where ${serverChecks.online}))::int`,
      minLatencyMs: sql<number | null>`min(${serverChecks.latencyMs}) filter (where ${serverChecks.online})`,
      maxLatencyMs: sql<number | null>`max(${serverChecks.latencyMs}) filter (where ${serverChecks.online})`,
      maxPlayers: sql<number | null>`max(${serverChecks.playersOnline})`,
    })
    .from(serverChecks)
    .where(where);
  const row = rows[0];
  const totalChecks = row?.totalChecks ?? 0;
  const successfulChecks = row?.successfulChecks ?? 0;
  return {
    totalChecks,
    successfulChecks,
    uptimePercent: totalChecks === 0 ? null : Math.round((successfulChecks / totalChecks) * 10_000) / 100,
    avgLatencyMs: row?.avgLatencyMs ?? null,
    minLatencyMs: row?.minLatencyMs ?? null,
    maxLatencyMs: row?.maxLatencyMs ?? null,
    maxPlayers: row?.maxPlayers ?? null,
  };
}

/** Delete only the active tenant’s checks. */
export async function deleteChecksOlderThan(db: Database, cutoff: Date): Promise<number> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(serverChecks)
    .where(and(eq(serverChecks.tenantId, tenantId), lte(serverChecks.checkedAt, cutoff)))
    .returning({ id: serverChecks.id });
  return rows.length;
}

/* -------------------------------------------------------------------------- */
/* Incidents                                                                   */
/* -------------------------------------------------------------------------- */

export async function getOpenIncident(db: Database, serverId: string): Promise<ServerIncidentRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.serverIncidents.findFirst({
      where: and(
        eq(serverIncidents.tenantId, tenantId),
        eq(serverIncidents.serverId, serverId),
        eq(serverIncidents.status, "open"),
      ),
      orderBy: [desc(serverIncidents.startedAt)],
    })) ?? null
  );
}

export async function createIncident(
  db: DbExecutor,
  input: {
    serverId: string;
    startedAt: Date;
    detectedAt: Date;
    lastSuccessAt?: Date | null;
    lastKnownPlayers?: number | null;
    failureReason?: string | null;
    maintenanceSuppressed?: boolean;
    offlineNotificationKey?: string | null;
  },
): Promise<ServerIncidentRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(serverIncidents)
    .values({
      tenantId,
      serverId: input.serverId,
      startedAt: input.startedAt,
      detectedAt: input.detectedAt,
      lastSuccessAt: input.lastSuccessAt ?? null,
      lastKnownPlayers: input.lastKnownPlayers ?? null,
      failureReason: input.failureReason ?? null,
      maintenanceSuppressed: input.maintenanceSuppressed ?? false,
      offlineNotificationKey: input.offlineNotificationKey ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createIncident returned no row");
  return row;
}

export async function updateIncident(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof serverIncidents.$inferInsert>,
): Promise<ServerIncidentRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(serverIncidents)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(serverIncidents.id, id), eq(serverIncidents.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function listIncidents(
  db: Database,
  filters: {
    serverId?: string;
    status?: ServerIncidentRow["status"];
    from?: Date;
    to?: Date;
    page: number;
    pageSize: number;
  },
): Promise<{ items: ServerIncidentRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(serverIncidents.tenantId, tenantId)];
  if (filters.serverId) conditions.push(eq(serverIncidents.serverId, filters.serverId));
  if (filters.status) conditions.push(eq(serverIncidents.status, filters.status));
  if (filters.from) conditions.push(gte(serverIncidents.startedAt, filters.from));
  if (filters.to) conditions.push(lte(serverIncidents.startedAt, filters.to));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(serverIncidents)
      .where(where)
      .orderBy(desc(serverIncidents.startedAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(serverIncidents).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function countOpenIncidents(db: Database): Promise<number> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ value: count() })
    .from(serverIncidents)
    .where(and(eq(serverIncidents.tenantId, tenantId), eq(serverIncidents.status, "open")));
  return rows[0]?.value ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Maintenance windows                                                         */
/* -------------------------------------------------------------------------- */

export async function createMaintenanceWindow(
  db: DbExecutor,
  input: {
    serverId: string;
    title: string;
    startsAt: Date;
    endsAt: Date;
    suppressNotifications: boolean;
    createdBy: string;
  },
): Promise<MaintenanceWindowRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(maintenanceWindows)
    .values({ ...input, tenantId })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createMaintenanceWindow returned no row");
  return row;
}

export async function getActiveMaintenanceWindow(
  db: Database,
  serverId: string,
  now = new Date(),
): Promise<MaintenanceWindowRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.maintenanceWindows.findFirst({
      where: and(
        eq(maintenanceWindows.tenantId, tenantId),
        eq(maintenanceWindows.serverId, serverId),
        lte(maintenanceWindows.startsAt, now),
        gte(maintenanceWindows.endsAt, now),
      ),
      orderBy: [desc(maintenanceWindows.startsAt)],
    })) ?? null
  );
}

export async function listMaintenanceWindows(
  db: Database,
  filters: { serverId: string; page: number; pageSize: number },
): Promise<{ items: MaintenanceWindowRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = and(
    eq(maintenanceWindows.tenantId, tenantId),
    eq(maintenanceWindows.serverId, filters.serverId),
  );
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(maintenanceWindows)
      .where(where)
      .orderBy(desc(maintenanceWindows.startsAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(maintenanceWindows).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/**
 * Windows whose "started" or "ended" notice has not been queued yet. Only
 * windows of enabled, non-deleted servers are returned.
 */
export async function listMaintenanceWindowsDue(
  db: Database,
  now = new Date(),
): Promise<MaintenanceWindowRow[]> {
  return db
    .select({ window: maintenanceWindows })
    .from(maintenanceWindows)
    .innerJoin(minecraftServers, eq(maintenanceServersId(), minecraftServers.id))
    .innerJoin(tenants, eq(tenants.id, maintenanceWindows.tenantId))
    .where(
      and(
        eq(tenants.status, "active"),
        eq(minecraftServers.enabled, true),
        isNull(minecraftServers.deletedAt),
        or(
          and(lte(maintenanceWindows.startsAt, now), isNull(maintenanceWindows.startedNotifiedAt)),
          and(lte(maintenanceWindows.endsAt, now), isNull(maintenanceWindows.endedNotifiedAt)),
        ),
      ),
    )
    .orderBy(asc(maintenanceWindows.startsAt))
    .then((rows) => rows.map((row) => row.window));
}

/** Names the foreign key column once so the join above stays readable. */
function maintenanceServersId() {
  return maintenanceWindows.serverId;
}

export async function markMaintenanceNotified(
  db: DbExecutor,
  id: string,
  field: "started" | "ended",
  at = new Date(),
): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const patch = field === "started" ? { startedNotifiedAt: at } : { endedNotifiedAt: at };
  const rows = await db
    .update(maintenanceWindows)
    .set(patch)
    .where(and(eq(maintenanceWindows.id, id), eq(maintenanceWindows.tenantId, tenantId)))
    .returning({ id: maintenanceWindows.id });
  return rows.length > 0;
}

export async function deleteMaintenanceWindow(db: DbExecutor, id: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(maintenanceWindows)
    .where(and(eq(maintenanceWindows.id, id), eq(maintenanceWindows.tenantId, tenantId)))
    .returning({ id: maintenanceWindows.id });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Aggregates                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Rolls raw checks into an hourly or daily bucket. Re-running for the same
 * bucket replaces the previous aggregate, so late-arriving checks are counted.
 */
export async function upsertUptimeAggregate(
  db: DbExecutor,
  input: {
    serverId: string;
    granularity: UptimeAggregateRow["granularity"];
    bucketStart: Date;
    totalChecks: number;
    successfulChecks: number;
    uptimePercent: number;
    avgLatencyMs: number | null;
    minLatencyMs: number | null;
    maxLatencyMs: number | null;
    maxPlayers: number | null;
    downtimeSeconds: number;
  },
): Promise<UptimeAggregateRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(uptimeAggregates)
    .values({ ...input, tenantId })
    .onConflictDoUpdate({
      target: [uptimeAggregates.serverId, uptimeAggregates.granularity, uptimeAggregates.bucketStart],
      set: {
        totalChecks: input.totalChecks,
        successfulChecks: input.successfulChecks,
        uptimePercent: input.uptimePercent,
        avgLatencyMs: input.avgLatencyMs,
        minLatencyMs: input.minLatencyMs,
        maxLatencyMs: input.maxLatencyMs,
        maxPlayers: input.maxPlayers,
        downtimeSeconds: input.downtimeSeconds,
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertUptimeAggregate returned no row");
  return row;
}

export async function listUptimeAggregates(
  db: Database,
  filters: {
    serverId: string;
    granularity: UptimeAggregateRow["granularity"];
    from?: Date;
    to?: Date;
    limit?: number;
  },
): Promise<UptimeAggregateRow[]> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [
    eq(uptimeAggregates.tenantId, tenantId),
    eq(uptimeAggregates.serverId, filters.serverId),
    eq(uptimeAggregates.granularity, filters.granularity),
  ];
  if (filters.from) conditions.push(gte(uptimeAggregates.bucketStart, filters.from));
  if (filters.to) conditions.push(lte(uptimeAggregates.bucketStart, filters.to));
  return db
    .select()
    .from(uptimeAggregates)
    .where(and(...conditions))
    .orderBy(asc(uptimeAggregates.bucketStart))
    .limit(filters.limit ?? 720);
}

/** Status counts across all enabled servers, for the overview page. */
export async function countServersByStatus(db: Database): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ status: minecraftServers.status, value: count() })
    .from(minecraftServers)
    .where(
      and(
        eq(minecraftServers.tenantId, tenantId),
        eq(minecraftServers.enabled, true),
        isNull(minecraftServers.deletedAt),
      ),
    )
    .groupBy(minecraftServers.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.value]));
}

export async function listServersByIds(db: Database, ids: string[]): Promise<MinecraftServerRow[]> {
  if (ids.length === 0) return [];
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(minecraftServers)
    .where(and(eq(minecraftServers.tenantId, tenantId), inArray(minecraftServers.id, ids)));
}
