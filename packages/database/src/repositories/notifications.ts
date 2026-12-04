import { and, asc, count, desc, eq, gte, inArray, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../client.js";
import { notificationDeliveries } from "../schema/admin.js";
import {
  channelSetupOperations,
  managedChannels,
  notificationRoutes,
  type ChannelSetupItem,
  type ChannelSetupRole,
  type ChannelSetupStatus,
} from "../schema/notifications.js";
import { requireTenantId } from "../tenant-scope.js";

export type NotificationRouteRow = typeof notificationRoutes.$inferSelect;
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
export type ChannelSetupOperationRow = typeof channelSetupOperations.$inferSelect;
export type ManagedChannelRow = typeof managedChannels.$inferSelect;

/* -------------------------------------------------------------------------- */
/* Routes                                                                      */
/* -------------------------------------------------------------------------- */

export async function listNotificationRoutes(db: DbExecutor): Promise<NotificationRouteRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(notificationRoutes)
    .where(eq(notificationRoutes.tenantId, tenantId))
    .orderBy(asc(notificationRoutes.category));
}

export async function getNotificationRoute(
  db: DbExecutor,
  category: string,
): Promise<NotificationRouteRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.notificationRoutes.findFirst({
      where: and(eq(notificationRoutes.tenantId, tenantId), eq(notificationRoutes.category, category)),
    })) ?? null
  );
}

export async function upsertNotificationRoute(
  db: DbExecutor,
  input: { category: string; channelId: string | null; enabled: boolean; actorId: string },
): Promise<NotificationRouteRow> {
  const tenantId = await requireTenantId(db);
  const now = new Date();
  const rows = await db
    .insert(notificationRoutes)
    .values({
      tenantId,
      category: input.category,
      channelId: input.channelId,
      enabled: input.enabled,
      updatedBy: input.actorId,
    })
    .onConflictDoUpdate({
      target: [notificationRoutes.tenantId, notificationRoutes.category],
      set: {
        channelId: input.channelId,
        enabled: input.enabled,
        updatedBy: input.actorId,
        updatedAt: now,
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertNotificationRoute returned no row");
  return row;
}

/** Removes the route so the category falls back to its legacy behaviour. */
export async function deleteNotificationRoute(db: DbExecutor, category: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(notificationRoutes)
    .where(and(eq(notificationRoutes.tenantId, tenantId), eq(notificationRoutes.category, category)))
    .returning({ category: notificationRoutes.category });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Delivery history                                                            */
/* -------------------------------------------------------------------------- */

export interface DeliveryFilters {
  category?: string;
  status?: NotificationDeliveryRow["status"];
  from?: Date;
  to?: Date;
  page: number;
  pageSize: number;
}

export async function listNotificationDeliveries(
  db: Database,
  filters: DeliveryFilters,
): Promise<{ items: NotificationDeliveryRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(notificationDeliveries.tenantId, tenantId)];
  if (filters.category) conditions.push(eq(notificationDeliveries.category, filters.category));
  if (filters.status) conditions.push(eq(notificationDeliveries.status, filters.status));
  if (filters.from) conditions.push(gte(notificationDeliveries.createdAt, filters.from));
  if (filters.to) conditions.push(lte(notificationDeliveries.createdAt, filters.to));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(notificationDeliveries)
      .where(where)
      .orderBy(desc(notificationDeliveries.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(notificationDeliveries).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/** Counts per status since `since`, optionally for one category. */
export async function countDeliveriesByStatus(
  db: Database,
  since: Date,
  category?: string,
): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [
    eq(notificationDeliveries.tenantId, tenantId),
    gte(notificationDeliveries.createdAt, since),
  ];
  if (category) conditions.push(eq(notificationDeliveries.category, category));
  const rows = await db
    .select({ status: notificationDeliveries.status, value: count() })
    .from(notificationDeliveries)
    .where(and(...conditions))
    .groupBy(notificationDeliveries.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.value]));
}

/* -------------------------------------------------------------------------- */
/* Setup operations                                                            */
/* -------------------------------------------------------------------------- */

export async function createSetupOperation(
  db: DbExecutor,
  input: {
    guildId: string;
    items: ChannelSetupItem[];
    roles: ChannelSetupRole[];
    staffRoleIds: string[];
    createdBy: string;
  },
): Promise<ChannelSetupOperationRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db.insert(channelSetupOperations).values({ ...input, tenantId }).returning();
  const row = rows[0];
  if (!row) throw new Error("createSetupOperation returned no row");
  return row;
}

export async function getSetupOperation(db: Database, id: string): Promise<ChannelSetupOperationRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.channelSetupOperations.findFirst({
      where: and(eq(channelSetupOperations.id, id), eq(channelSetupOperations.tenantId, tenantId)),
    })) ?? null
  );
}

export async function listSetupOperations(
  db: Database,
  guildId: string,
  limit = 10,
): Promise<ChannelSetupOperationRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(channelSetupOperations)
    .where(and(eq(channelSetupOperations.tenantId, tenantId), eq(channelSetupOperations.guildId, guildId)))
    .orderBy(desc(channelSetupOperations.createdAt))
    .limit(limit);
}

export async function updateSetupOperation(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof channelSetupOperations.$inferInsert>,
): Promise<ChannelSetupOperationRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(channelSetupOperations)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(channelSetupOperations.id, id), eq(channelSetupOperations.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

/**
 * Moves an operation into `running`. Returns null when it cannot be claimed:
 * it is still a draft, another run is already in progress for the guild
 * (enforced by the partial unique index), or it no longer exists.
 */
export async function claimSetupOperation(
  db: Database,
  id: string,
): Promise<ChannelSetupOperationRow | null> {
  const tenantId = await requireTenantId(db);
  const claimable: ChannelSetupStatus[] = ["confirmed", "partial", "failed", "completed"];
  try {
    const rows = await db
      .update(channelSetupOperations)
      .set({ status: "running", startedAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(channelSetupOperations.tenantId, tenantId),
          eq(channelSetupOperations.id, id),
          inArray(channelSetupOperations.status, claimable),
        ),
      )
      .returning();
    return rows[0] ?? null;
  } catch (error) {
    // 23505: another operation of this guild is already running.
    if ((error as { code?: string }).code === "23505") return null;
    throw error;
  }
}

/* -------------------------------------------------------------------------- */
/* Managed channels                                                            */
/* -------------------------------------------------------------------------- */

export async function listManagedChannels(db: Database, guildId: string): Promise<ManagedChannelRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(managedChannels)
    .where(and(eq(managedChannels.tenantId, tenantId), eq(managedChannels.guildId, guildId)))
    .orderBy(asc(managedChannels.name));
}

export async function getManagedChannelByPurpose(
  db: DbExecutor,
  guildId: string,
  purpose: string,
): Promise<ManagedChannelRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.managedChannels.findFirst({
      where: and(
        eq(managedChannels.tenantId, tenantId),
        eq(managedChannels.guildId, guildId),
        eq(managedChannels.purpose, purpose),
      ),
    })) ?? null
  );
}

export async function getManagedChannelByChannelId(
  db: DbExecutor,
  guildId: string,
  channelId: string,
): Promise<ManagedChannelRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.managedChannels.findFirst({
      where: and(
        eq(managedChannels.tenantId, tenantId),
        eq(managedChannels.guildId, guildId),
        eq(managedChannels.channelId, channelId),
      ),
    })) ?? null
  );
}

export async function upsertManagedChannel(
  db: DbExecutor,
  input: {
    guildId: string;
    channelId: string;
    parentChannelId: string | null;
    kind: "category" | "text";
    purpose: string;
    name: string;
    visibility: ManagedChannelRow["visibility"];
    operationId: string | null;
    createdBy: string;
  },
): Promise<ManagedChannelRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(managedChannels)
    .values({ ...input, tenantId })
    .onConflictDoUpdate({
      target: [managedChannels.tenantId, managedChannels.channelId],
      set: {
        parentChannelId: input.parentChannelId,
        kind: input.kind,
        purpose: input.purpose,
        name: input.name,
        visibility: input.visibility,
        operationId: input.operationId,
        updatedAt: new Date(),
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertManagedChannel returned no row");
  return row;
}

/** True when the guild currently has a setup run in progress. */
export async function hasRunningSetup(db: Database, guildId: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ value: count() })
    .from(channelSetupOperations)
    .where(
      and(
        eq(channelSetupOperations.tenantId, tenantId),
        eq(channelSetupOperations.guildId, guildId),
        eq(channelSetupOperations.status, "running"),
      ),
    );
  return (rows[0]?.value ?? 0) > 0;
}

/** Operations that were left running by a crashed process. */
export async function listStaleRunningOperations(db: Database, olderThan: Date): Promise<ChannelSetupOperationRow[]> {
  return db
    .select()
    .from(channelSetupOperations)
    .where(
      and(
        eq(channelSetupOperations.status, "running"),
        or(isNull(channelSetupOperations.startedAt), lte(channelSetupOperations.startedAt, olderThan)),
      ),
    );
}

/** Raw count used by the health checks and tests. */
export async function countManagedChannels(db: Database, guildId: string): Promise<number> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(managedChannels)
    .where(and(eq(managedChannels.tenantId, tenantId), eq(managedChannels.guildId, guildId)));
  return rows[0]?.value ?? 0;
}
