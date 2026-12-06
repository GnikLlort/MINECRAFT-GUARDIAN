import { and, asc, count, desc, eq, gt, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../client.js";
import { auditLogs } from "../schema/admin.js";
import { users } from "../schema/core.js";
import {
  planEntitlements,
  plans,
  tenantAuditLogs,
  tenantFeatureEntitlements,
  tenantIntegrations,
  tenantMembers,
  tenantSettings,
  tenantSubscriptions,
  tenants,
} from "../schema/tenant.js";
import { invalidateTenantScopeCache } from "../tenant-scope.js";

export type TenantRow = typeof tenants.$inferSelect;
export type TenantMemberRow = typeof tenantMembers.$inferSelect;
export type TenantMemberRole = TenantMemberRow["role"];
export type TenantMemberSource = TenantMemberRow["source"];
export type TenantStatus = TenantRow["status"];
export type PlanRow = typeof plans.$inferSelect;
export type PlanEntitlementRow = typeof planEntitlements.$inferSelect;
export type TenantSubscriptionRow = typeof tenantSubscriptions.$inferSelect;
export type TenantFeatureEntitlementRow = typeof tenantFeatureEntitlements.$inferSelect;
export type TenantAuditLogRow = typeof tenantAuditLogs.$inferSelect;
export type TenantIntegrationRow = typeof tenantIntegrations.$inferSelect;
export type TenantIntegrationKind = TenantIntegrationRow["kind"];

/* -------------------------------------------------------------------------- */
/* Tenants                                                                     */
/* -------------------------------------------------------------------------- */

export interface TenantBootstrapInput {
  guildId: string;
  name: string;
  iconUrl: string | null;
  guildOwnerDiscordId: string;
  actorId: string;
  sessionId: string | null;
  botPermissions: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/** Narrow first-tenant capability; the database validates caller role and session. */
export async function bootstrapTenant(
  db: Database,
  input: TenantBootstrapInput,
): Promise<{ tenantId: string; created: boolean }> {
  const result = await db.execute(sql`
    SELECT * FROM guardian_private.bootstrap_tenant(
      ${input.guildId}, ${input.name}, ${input.iconUrl}, ${input.guildOwnerDiscordId},
      ${input.actorId}, ${input.sessionId}::uuid, ${input.botPermissions},
      ${input.ipAddress ?? null}, ${input.userAgent ?? null}
    )
  `);
  const rows =
    (result as unknown as { rows?: { bootstrapped_tenant_id: string; created: boolean }[] }).rows ?? [];
  const row = rows[0];
  if (!row) throw new Error("tenant bootstrap returned no result");
  invalidateTenantScopeCache();
  invalidateSingleTenantCache();
  return { tenantId: row.bootstrapped_tenant_id, created: row.created };
}

/** Records guild removal through a bot-only database capability. */
export async function recordBotRemoval(db: Database, guildId: string): Promise<string | null> {
  const result = await db.execute(sql`SELECT guardian_private.record_bot_removal(${guildId}) AS tenant_id`);
  const rows = (result as unknown as { rows?: { tenant_id: string | null }[] }).rows ?? [];
  return rows[0]?.tenant_id ?? null;
}

export interface CreateTenantInput {
  guildId: string;
  name?: string | null;
  iconUrl?: string | null;
  guildOwnerDiscordId?: string | null;
  createdBy?: string | null;
  botInstalled?: boolean;
  status?: TenantStatus;
}

/** Idempotently registers a guild. Returns the tenant and whether it is new. */
export async function ensureTenant(
  db: DbExecutor,
  input: CreateTenantInput,
): Promise<{ tenant: TenantRow; created: boolean }> {
  const existing = await getTenantByGuildId(db, input.guildId);
  if (existing) {
    const [updated] = await db
      .update(tenants)
      .set({
        name: input.name ?? existing.name,
        iconUrl: input.iconUrl ?? existing.iconUrl,
        guildOwnerDiscordId: input.guildOwnerDiscordId ?? existing.guildOwnerDiscordId,
        botInstalled: input.botInstalled ?? existing.botInstalled,
        updatedAt: new Date(),
      })
      .where(eq(tenants.id, existing.id))
      .returning();
    return { tenant: updated ?? existing, created: false };
  }
  const [created] = await db
    .insert(tenants)
    .values({
      guildId: input.guildId,
      name: input.name ?? null,
      iconUrl: input.iconUrl ?? null,
      guildOwnerDiscordId: input.guildOwnerDiscordId ?? null,
      createdBy: input.createdBy ?? null,
      botInstalled: input.botInstalled ?? false,
      status: input.status ?? "active",
    })
    .onConflictDoNothing({ target: tenants.guildId })
    .returning();
  invalidateTenantScopeCache();
  invalidateSingleTenantCache();
  if (created) return { tenant: created, created: true };
  // Another process inserted the same guild between the lookup and the insert.
  const raced = await getTenantByGuildId(db, input.guildId);
  if (!raced) throw new Error("ensureTenant could not read the tenant it just created");
  return { tenant: raced, created: false };
}

export async function getTenantById(db: DbExecutor, id: string): Promise<TenantRow | null> {
  return (await db.query.tenants.findFirst({ where: eq(tenants.id, id) })) ?? null;
}

export async function getTenantByGuildId(db: DbExecutor, guildId: string): Promise<TenantRow | null> {
  return (await db.query.tenants.findFirst({ where: eq(tenants.guildId, guildId) })) ?? null;
}

export interface TenantFilters {
  status?: TenantStatus;
  search?: string;
  page?: number;
  pageSize?: number;
}

/** Platform-wide listing. Only the platform owner dashboard calls this. */
export async function listTenants(
  db: Database,
  filters: TenantFilters = {},
): Promise<{ items: TenantRow[]; total: number }> {
  const conditions: SQL[] = [];
  if (filters.status) conditions.push(eq(tenants.status, filters.status));
  if (filters.search) {
    const pattern = `%${filters.search.replace(/[%_]/g, (value) => `\\${value}`)}%`;
    conditions.push(
      or(
        sql`${tenants.name} ILIKE ${pattern}`,
        sql`${tenants.guildId} = ${filters.search.replace(/\D/g, "") || "0"}`,
      ) as SQL,
    );
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 25));
  const [items, total] = await Promise.all([
    db
      .select()
      .from(tenants)
      .where(where)
      .orderBy(desc(tenants.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(tenants).where(where),
  ]);
  return { items, total: total[0]?.value ?? 0 };
}

/** Minimal tenant catalog granted to guardian_worker for scheduled fan-out. */
export async function listActiveTenants(
  db: Database,
): Promise<{ id: string; guildId: string; name: string | null }[]> {
  const result = await db.execute(sql`SELECT * FROM guardian_private.list_active_worker_tenants()`);
  const rows =
    (result as unknown as { rows?: { id: string; guild_id: string; name: string | null }[] }).rows ?? [];
  return rows.map((row) => ({ id: row.id, guildId: row.guild_id, name: row.name }));
}

/** Resolves a single active tenant for worker queue validation. */
export async function getActiveWorkerTenant(
  db: Database,
  tenantId: string,
): Promise<Pick<TenantRow, "id" | "guildId" | "name"> | null> {
  const result = await db.execute(
    sql`SELECT * FROM guardian_private.get_active_worker_tenant(${tenantId}::uuid)`,
  );
  const rows =
    (result as unknown as { rows?: { id: string; guild_id: string; name: string | null }[] }).rows ?? [];
  const row = rows[0];
  return row ? { id: row.id, guildId: row.guild_id, name: row.name } : null;
}

/** Minimal Discord-guild lookup granted only to guardian_bot. */
export async function discoverBotTenant(
  db: Database,
  guildId: string,
): Promise<Pick<TenantRow, "id" | "guildId" | "status"> | null> {
  const result = await db.execute(sql`SELECT * FROM guardian_private.discover_bot_tenant(${guildId})`);
  const rows =
    (result as unknown as { rows?: { id: string; guild_id: string; status: TenantStatus }[] }).rows ?? [];
  const row = rows[0];
  return row ? { id: row.id, guildId: row.guild_id, status: row.status } : null;
}

let singleTenantCache: { value: boolean; expiresAt: number } | null = null;

/**
 * True when exactly one live tenant exists.
 *
 * This is the compatibility window for a legacy single-guild installation
 * (and its tests): application roles created before tenant_members exist keep
 * working. With two or more tenants the answer is false and only explicit
 * memberships grant access.
 */
export async function isLegacySingleTenant(db: DbExecutor): Promise<boolean> {
  if (singleTenantCache && singleTenantCache.expiresAt > Date.now()) return singleTenantCache.value;
  const rows = await db
    .select({ value: count() })
    .from(tenants)
    .where(and(ne(tenants.status, "deleted"), isNull(tenants.deletedAt)));
  const value = (rows[0]?.value ?? 0) === 1;
  singleTenantCache = { value, expiresAt: Date.now() + 5_000 };
  return value;
}

export function invalidateSingleTenantCache(): void {
  singleTenantCache = null;
}

export async function listActiveTenantIds(db: Database): Promise<string[]> {
  const rows = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(and(eq(tenants.status, "active"), isNull(tenants.deletedAt)));
  return rows.map((row) => row.id);
}

export async function countTenantsByStatus(db: Database): Promise<Record<string, number>> {
  const rows = await db
    .select({ status: tenants.status, value: count() })
    .from(tenants)
    .groupBy(tenants.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.value]));
}

export async function updateTenant(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof tenants.$inferInsert>,
): Promise<TenantRow | null> {
  const [row] = await db
    .update(tenants)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(tenants.id, id))
    .returning();
  return row ?? null;
}

export async function setTenantStatus(
  db: DbExecutor,
  id: string,
  input: { status: TenantStatus; actorId: string; reason?: string | null },
): Promise<TenantRow | null> {
  const suspended = input.status === "suspended" || input.status === "deleted";
  const [row] = await db
    .update(tenants)
    .set({
      status: input.status,
      suspendedAt: suspended ? new Date() : null,
      suspendedBy: suspended ? input.actorId : null,
      suspendedReason: suspended ? (input.reason ?? null) : null,
      deletedAt: input.status === "deleted" ? new Date() : null,
      updatedAt: new Date(),
    })
    .where(eq(tenants.id, id))
    .returning();
  invalidateTenantScopeCache();
  invalidateSingleTenantCache();
  return row ?? null;
}

export async function recordInstallation(
  db: DbExecutor,
  id: string,
  input: { installed: boolean; name?: string | null; iconUrl?: string | null; permissions?: string | null },
): Promise<TenantRow | null> {
  const [row] = await db
    .update(tenants)
    .set({
      botInstalled: input.installed,
      botJoinedAt: input.installed ? new Date() : null,
      botLastValidatedAt: new Date(),
      name: input.name ?? undefined,
      iconUrl: input.iconUrl ?? undefined,
      botPermissions: input.permissions ?? undefined,
      updatedAt: new Date(),
    })
    .where(eq(tenants.id, id))
    .returning();
  return row ?? null;
}

export async function completeTenantOnboarding(db: DbExecutor, id: string): Promise<TenantRow | null> {
  const [row] = await db
    .update(tenants)
    .set({ onboardingCompletedAt: new Date(), updatedAt: new Date() })
    .where(eq(tenants.id, id))
    .returning();
  return row ?? null;
}

/* -------------------------------------------------------------------------- */
/* Membership                                                                  */
/* -------------------------------------------------------------------------- */

export async function getTenantMember(
  db: DbExecutor,
  tenantId: string,
  discordId: string,
): Promise<TenantMemberRow | null> {
  return (
    (await db.query.tenantMembers.findFirst({
      where: and(
        eq(tenantMembers.tenantId, tenantId),
        eq(tenantMembers.discordId, discordId),
        isNull(tenantMembers.revokedAt),
      ),
    })) ?? null
  );
}

export async function listTenantMembers(db: DbExecutor, tenantId: string): Promise<TenantMemberRow[]> {
  return db
    .select()
    .from(tenantMembers)
    .where(and(eq(tenantMembers.tenantId, tenantId), isNull(tenantMembers.revokedAt)))
    .orderBy(asc(tenantMembers.role), asc(tenantMembers.discordId));
}

export interface TenantMemberProfileRow extends TenantMemberRow {
  username: string | null;
  globalName: string | null;
  avatarUrl: string | null;
  lastLoginAt: Date | null;
}

/** Lists identity profiles only for members of the explicitly selected tenant. */
export async function listTenantMembersWithProfiles(
  tenantDb: DbExecutor,
  authDb: DbExecutor,
  tenantId: string,
  filters: { search?: string; page?: number; pageSize?: number } = {},
): Promise<{ items: TenantMemberProfileRow[]; total: number }> {
  // Fetch membership through the tenant-data connection so PostgreSQL RLS
  // remains the boundary. Only then read identity profiles for those IDs.
  const members = await listTenantMembers(tenantDb, tenantId);
  if (members.length === 0) return { items: [], total: 0 };
  const profileRows = await authDb
    .select({
      discordId: users.discordId,
      username: users.username,
      globalName: users.globalName,
      avatarUrl: users.avatarUrl,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(
      inArray(
        users.discordId,
        members.map((member) => member.discordId),
      ),
    );
  const profiles = new Map(profileRows.map((profile) => [profile.discordId, profile]));
  const search = filters.search?.toLocaleLowerCase();
  const matching = members
    .map((member) => {
      const profile = profiles.get(member.discordId);
      return {
        ...member,
        username: profile?.username ?? null,
        globalName: profile?.globalName ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
        lastLoginAt: profile?.lastLoginAt ?? null,
      };
    })
    .filter(
      (member) =>
        !search ||
        member.discordId.toLocaleLowerCase().includes(search) ||
        member.username?.toLocaleLowerCase().includes(search) ||
        member.globalName?.toLocaleLowerCase().includes(search),
    );
  const page = Math.max(1, filters.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize ?? 25));
  const start = (page - 1) * pageSize;
  return { items: matching.slice(start, start + pageSize), total: matching.length };
}

/** Every live membership of one Discord account, across the tenants it can use. */
export async function listTenantMembershipsForUser(
  db: Database,
  discordId: string,
): Promise<(TenantMemberRow & { tenant: TenantRow })[]> {
  const rows = await db
    .select({ member: tenantMembers, tenant: tenants })
    .from(tenantMembers)
    .innerJoin(tenants, eq(tenants.id, tenantMembers.tenantId))
    .where(and(eq(tenantMembers.discordId, discordId), isNull(tenantMembers.revokedAt)))
    .orderBy(asc(tenants.name));
  return rows.map((row) => ({ ...row.member, tenant: row.tenant }));
}

/** Inserts only the Discord-verified guild owner membership needed during login. */
export async function insertDiscordGuildOwnerMembership(
  db: DbExecutor,
  tenantId: string,
  discordId: string,
): Promise<void> {
  const now = new Date();
  await db.execute(sql`
    INSERT INTO public.tenant_members
      (tenant_id, discord_id, role, source, granted_by, reason, verified_at, last_verified_at)
    VALUES
      (${tenantId}, ${discordId}, 'TENANT_OWNER', 'discord_permission', 'discord',
       'Discord guild ownership', ${now}, ${now})
    ON CONFLICT DO NOTHING
  `);
}

export async function upsertTenantMember(
  db: DbExecutor,
  input: {
    tenantId: string;
    discordId: string;
    role: TenantMemberRole;
    source?: TenantMemberSource;
    grantedBy?: string | null;
    reason?: string | null;
    verified?: boolean;
  },
): Promise<TenantMemberRow> {
  const now = new Date();
  const [row] = await db
    .insert(tenantMembers)
    .values({
      tenantId: input.tenantId,
      discordId: input.discordId,
      role: input.role,
      source: input.source ?? "manual",
      grantedBy: input.grantedBy ?? null,
      reason: input.reason ?? null,
      verifiedAt: input.verified ? now : null,
      lastVerifiedAt: input.verified ? now : null,
    })
    .onConflictDoUpdate({
      target: [tenantMembers.tenantId, tenantMembers.discordId],
      targetWhere: sql`${tenantMembers.revokedAt} IS NULL`,
      set: {
        role: input.role,
        source: input.source ?? "manual",
        grantedBy: input.grantedBy ?? null,
        reason: input.reason ?? null,
        lastVerifiedAt: input.verified ? now : null,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("upsertTenantMember returned no row");
  return row;
}

export async function revokeTenantMember(
  db: DbExecutor,
  input: { tenantId: string; discordId: string; revokedBy: string; reason?: string | null },
): Promise<boolean> {
  const rows = await db
    .update(tenantMembers)
    .set({
      revokedAt: new Date(),
      revokedBy: input.revokedBy,
      reason: input.reason ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tenantMembers.tenantId, input.tenantId),
        eq(tenantMembers.discordId, input.discordId),
        isNull(tenantMembers.revokedAt),
      ),
    )
    .returning({ id: tenantMembers.id });
  return rows.length > 0;
}

/** Removes the automatically granted admin row after a permission loss. */
export async function revokeAutomaticMembership(
  db: DbExecutor,
  input: { tenantId: string; discordId: string; revokedBy: string; reason: string },
): Promise<boolean> {
  const rows = await db
    .update(tenantMembers)
    .set({ revokedAt: new Date(), revokedBy: input.revokedBy, reason: input.reason, updatedAt: new Date() })
    .where(
      and(
        eq(tenantMembers.tenantId, input.tenantId),
        eq(tenantMembers.discordId, input.discordId),
        eq(tenantMembers.source, "discord_permission"),
        isNull(tenantMembers.revokedAt),
      ),
    )
    .returning({ id: tenantMembers.id });
  return rows.length > 0;
}

export async function countTenantOwners(db: DbExecutor, tenantId: string): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(tenantMembers)
    .where(
      and(
        eq(tenantMembers.tenantId, tenantId),
        eq(tenantMembers.role, "TENANT_OWNER"),
        isNull(tenantMembers.revokedAt),
      ),
    );
  return rows[0]?.value ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export async function getTenantSettingRaw(
  db: DbExecutor,
  tenantId: string,
  key: string,
): Promise<unknown | undefined> {
  const row = await db.query.tenantSettings.findFirst({
    where: and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, key)),
  });
  return row?.value;
}

export async function listTenantSettings(
  db: DbExecutor,
  tenantId: string,
): Promise<{ key: string; value: unknown }[]> {
  const rows = await db
    .select({ key: tenantSettings.key, value: tenantSettings.value })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return rows;
}

export async function setTenantSetting(
  db: DbExecutor,
  input: { tenantId: string; key: string; value: unknown; updatedBy: string },
): Promise<void> {
  await db
    .insert(tenantSettings)
    .values({ tenantId: input.tenantId, key: input.key, value: input.value, updatedBy: input.updatedBy })
    .onConflictDoUpdate({
      target: [tenantSettings.tenantId, tenantSettings.key],
      set: {
        value: input.value,
        updatedBy: input.updatedBy,
        updatedAt: new Date(),
        version: sql`${tenantSettings.version} + 1`,
      },
    });
}

/* -------------------------------------------------------------------------- */
/* Plans, subscriptions and entitlements                                       */
/* -------------------------------------------------------------------------- */

export interface PlanWithEntitlements extends PlanRow {
  entitlements: PlanEntitlementRow[];
}

export async function listPlans(
  db: Database,
  options: { includeArchived?: boolean; publicOnly?: boolean } = {},
): Promise<PlanWithEntitlements[]> {
  const conditions: SQL[] = [];
  if (!options.includeArchived) conditions.push(isNull(plans.archivedAt));
  if (options.publicOnly) conditions.push(eq(plans.isPublic, true));
  const planRows = await db
    .select()
    .from(plans)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(plans.sortOrder), asc(plans.name));
  if (planRows.length === 0) return [];
  const entitlements = await db
    .select()
    .from(planEntitlements)
    .where(
      inArray(
        planEntitlements.planId,
        planRows.map((plan) => plan.id),
      ),
    );
  return planRows.map((plan) => ({
    ...plan,
    entitlements: entitlements.filter((entitlement) => entitlement.planId === plan.id),
  }));
}

export async function getPlanById(db: DbExecutor, id: string): Promise<PlanWithEntitlements | null> {
  const plan = await db.query.plans.findFirst({ where: eq(plans.id, id) });
  if (!plan) return null;
  const entitlements = await db.select().from(planEntitlements).where(eq(planEntitlements.planId, plan.id));
  return { ...plan, entitlements };
}

export async function getPlanByCode(db: DbExecutor, code: string): Promise<PlanWithEntitlements | null> {
  const plan = await db.query.plans.findFirst({ where: eq(plans.code, code) });
  if (!plan) return null;
  const entitlements = await db.select().from(planEntitlements).where(eq(planEntitlements.planId, plan.id));
  return { ...plan, entitlements };
}

export async function createPlan(db: DbExecutor, input: typeof plans.$inferInsert): Promise<PlanRow> {
  const [row] = await db.insert(plans).values(input).returning();
  if (!row) throw new Error("createPlan returned no row");
  return row;
}

export async function updatePlan(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof plans.$inferInsert>,
): Promise<PlanRow | null> {
  const [row] = await db
    .update(plans)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(plans.id, id))
    .returning();
  return row ?? null;
}

export async function setPlanEntitlement(
  db: DbExecutor,
  input: {
    planId: string;
    feature: string;
    enabled: boolean;
    limitValue: number | null;
    notes?: string | null;
  },
): Promise<void> {
  await db
    .insert(planEntitlements)
    .values({
      planId: input.planId,
      feature: input.feature,
      enabled: input.enabled,
      limitValue: input.limitValue,
      notes: input.notes ?? null,
    })
    .onConflictDoUpdate({
      target: [planEntitlements.planId, planEntitlements.feature],
      set: {
        enabled: input.enabled,
        limitValue: input.limitValue,
        notes: input.notes ?? null,
        updatedAt: new Date(),
      },
    });
}

export async function getActiveSubscription(
  db: DbExecutor,
  tenantId: string,
): Promise<(TenantSubscriptionRow & { plan: PlanWithEntitlements }) | null> {
  const row = await db.query.tenantSubscriptions.findFirst({
    where: and(
      eq(tenantSubscriptions.tenantId, tenantId),
      inArray(tenantSubscriptions.status, ["trialing", "active", "past_due"]),
      or(isNull(tenantSubscriptions.currentPeriodEnd), gt(tenantSubscriptions.currentPeriodEnd, new Date())),
    ),
    orderBy: desc(tenantSubscriptions.createdAt),
  });
  if (!row) return null;
  const plan = await getPlanById(db, row.planId);
  if (!plan) return null;
  return { ...row, plan };
}

export async function listSubscriptionsForTenant(
  db: DbExecutor,
  tenantId: string,
): Promise<TenantSubscriptionRow[]> {
  return db
    .select()
    .from(tenantSubscriptions)
    .where(eq(tenantSubscriptions.tenantId, tenantId))
    .orderBy(desc(tenantSubscriptions.createdAt));
}

export async function startSubscription(
  db: DbExecutor,
  input: {
    tenantId: string;
    planId: string;
    source: TenantSubscriptionRow["source"];
    createdBy: string;
    status?: TenantSubscriptionRow["status"];
    currentPeriodStart?: Date | null;
    currentPeriodEnd?: Date | null;
  },
): Promise<TenantSubscriptionRow> {
  // End any live subscription first; the partial unique index allows one.
  await db
    .update(tenantSubscriptions)
    .set({ status: "canceled", canceledAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(tenantSubscriptions.tenantId, input.tenantId),
        inArray(tenantSubscriptions.status, ["trialing", "active", "past_due"]),
      ),
    );
  const [row] = await db
    .insert(tenantSubscriptions)
    .values({
      tenantId: input.tenantId,
      planId: input.planId,
      source: input.source,
      createdBy: input.createdBy,
      status: input.status ?? "active",
      currentPeriodStart: input.currentPeriodStart ?? new Date(),
      currentPeriodEnd: input.currentPeriodEnd ?? null,
    })
    .returning();
  if (!row) throw new Error("startSubscription returned no row");
  return row;
}

export async function updateSubscription(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof tenantSubscriptions.$inferInsert>,
): Promise<TenantSubscriptionRow | null> {
  const [row] = await db
    .update(tenantSubscriptions)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(tenantSubscriptions.id, id))
    .returning();
  return row ?? null;
}

export async function listTenantEntitlementOverrides(
  db: DbExecutor,
  tenantId: string,
): Promise<TenantFeatureEntitlementRow[]> {
  return db.select().from(tenantFeatureEntitlements).where(eq(tenantFeatureEntitlements.tenantId, tenantId));
}

export async function setTenantEntitlementOverride(
  db: DbExecutor,
  input: {
    tenantId: string;
    feature: string;
    enabled: boolean;
    limitValue: number | null;
    reason?: string | null;
    grantedBy: string;
    expiresAt?: Date | null;
  },
): Promise<void> {
  await db
    .insert(tenantFeatureEntitlements)
    .values({
      tenantId: input.tenantId,
      feature: input.feature,
      enabled: input.enabled,
      limitValue: input.limitValue,
      reason: input.reason ?? null,
      grantedBy: input.grantedBy,
      expiresAt: input.expiresAt ?? null,
    })
    .onConflictDoUpdate({
      target: [tenantFeatureEntitlements.tenantId, tenantFeatureEntitlements.feature],
      set: {
        enabled: input.enabled,
        limitValue: input.limitValue,
        reason: input.reason ?? null,
        grantedBy: input.grantedBy,
        expiresAt: input.expiresAt ?? null,
        updatedAt: new Date(),
      },
    });
}

export async function deleteTenantEntitlementOverride(
  db: DbExecutor,
  tenantId: string,
  feature: string,
): Promise<boolean> {
  const rows = await db
    .delete(tenantFeatureEntitlements)
    .where(
      and(eq(tenantFeatureEntitlements.tenantId, tenantId), eq(tenantFeatureEntitlements.feature, feature)),
    )
    .returning({ feature: tenantFeatureEntitlements.feature });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Tenant audit log                                                            */
/* -------------------------------------------------------------------------- */

export async function writeTenantAuditLog(
  db: DbExecutor,
  input: {
    tenantId: string;
    actorId: string;
    actorType: string;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    result: "success" | "failure";
    metadata?: Record<string, unknown>;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  await db.insert(tenantAuditLogs).values({
    tenantId: input.tenantId,
    actorId: input.actorId,
    actorType: input.actorType,
    action: input.action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    result: input.result,
    metadata: input.metadata ?? {},
    ipAddress: input.ipAddress ?? null,
    userAgent: input.userAgent ?? null,
  });
}

export async function listTenantAuditLogs(
  db: Database,
  tenantId: string,
  filters: { actorId?: string; action?: string; page: number; pageSize: number } = { page: 1, pageSize: 25 },
): Promise<{ items: TenantAuditLogRow[]; total: number }> {
  const conditions: SQL[] = [eq(tenantAuditLogs.tenantId, tenantId)];
  if (filters.actorId) conditions.push(eq(tenantAuditLogs.actorId, filters.actorId));
  if (filters.action) conditions.push(eq(tenantAuditLogs.action, filters.action));
  const where = and(...conditions);
  const page = Math.max(1, filters.page);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize));
  const [items, total] = await Promise.all([
    db
      .select()
      .from(tenantAuditLogs)
      .where(where)
      .orderBy(desc(tenantAuditLogs.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(tenantAuditLogs).where(where),
  ]);
  return { items, total: total[0]?.value ?? 0 };
}

/** Platform view of every audit event, including tenant actions. */
export async function listAllAuditLogs(
  db: Database,
  filters: { tenantId?: string; action?: string; page: number; pageSize: number } = { page: 1, pageSize: 25 },
): Promise<{ items: (typeof auditLogs.$inferSelect)[]; total: number }> {
  const conditions: SQL[] = [];
  if (filters.tenantId) conditions.push(eq(auditLogs.tenantId, filters.tenantId));
  if (filters.action) conditions.push(eq(auditLogs.action, filters.action));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const page = Math.max(1, filters.page);
  const pageSize = Math.min(100, Math.max(1, filters.pageSize));
  const [items, total] = await Promise.all([
    db
      .select()
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(auditLogs).where(where),
  ]);
  return { items, total: total[0]?.value ?? 0 };
}

export async function countTenantAuditLogsSince(
  db: DbExecutor,
  tenantId: string,
  since: Date,
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(tenantAuditLogs)
    .where(and(eq(tenantAuditLogs.tenantId, tenantId), gt(tenantAuditLogs.createdAt, since)));
  return rows[0]?.value ?? 0;
}

/* -------------------------------------------------------------------------- */
/* Integrations                                                                */
/* -------------------------------------------------------------------------- */

export async function listTenantIntegrations(
  db: DbExecutor,
  tenantId: string,
): Promise<Omit<TenantIntegrationRow, "secretCiphertext">[]> {
  const rows = await db.select().from(tenantIntegrations).where(eq(tenantIntegrations.tenantId, tenantId));
  return rows.map(({ secretCiphertext: _secret, ...rest }) => rest);
}

export async function upsertTenantIntegration(
  db: DbExecutor,
  input: {
    tenantId: string;
    kind: TenantIntegrationKind;
    name: string;
    config?: Record<string, unknown>;
    secretCiphertext?: string | null;
    createdBy: string;
  },
): Promise<TenantIntegrationRow> {
  const [row] = await db
    .insert(tenantIntegrations)
    .values({
      tenantId: input.tenantId,
      kind: input.kind,
      name: input.name,
      config: input.config ?? {},
      secretCiphertext: input.secretCiphertext ?? null,
      createdBy: input.createdBy,
    })
    .onConflictDoUpdate({
      target: [tenantIntegrations.tenantId, tenantIntegrations.kind, tenantIntegrations.name],
      set: {
        config: input.config ?? {},
        secretCiphertext: input.secretCiphertext ?? null,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("upsertTenantIntegration returned no row");
  return row;
}

export async function deleteTenantIntegration(
  db: DbExecutor,
  tenantId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .delete(tenantIntegrations)
    .where(and(eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.id, id)))
    .returning({ id: tenantIntegrations.id });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Data export / deletion                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Deletes every tenant-owned row and the tenant itself, in one transaction.
 * Only reachable after an explicit confirmation and a platform-owner or
 * tenant-owner authorisation check; audit_logs rows are kept (tenant_id is set
 * to NULL by the foreign key) so the platform retains an accountability trail.
 */
export async function purgeTenant(db: Database, tenantId: string): Promise<void> {
  // audit_logs is append-only and has no foreign key to tenants, so the
  // platform keeps the trail after the tenant row is gone.
  await db.delete(tenants).where(eq(tenants.id, tenantId));
  invalidateTenantScopeCache();
  invalidateSingleTenantCache();
}
