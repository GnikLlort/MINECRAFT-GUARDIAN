import { and, count, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { currentTenantId } from "../tenant-scope.js";
import type { Database, DbExecutor } from "../client.js";
import { applicationRoles, permissionAssignments, users } from "../schema/core.js";

export type AppRole = "OWNER" | "ADMINISTRATOR" | "HEAD_MODERATOR" | "MODERATOR" | "SUPPORT" | "MEMBER";
export type RoleAssignmentRow = typeof applicationRoles.$inferSelect;
export type PermissionAssignmentRow = typeof permissionAssignments.$inferSelect;

/** Resolves the tenant for a legacy role query: explicit, ambient, or platform. */
function tenantCondition(tenantId: string | null | undefined) {
  const resolved = tenantId === undefined ? currentTenantId() : tenantId;
  return resolved ? eq(applicationRoles.tenantId, resolved) : isNull(applicationRoles.tenantId);
}

export async function getActiveRoles(
  db: DbExecutor,
  discordId: string,
  tenantId?: string | null,
): Promise<AppRole[]> {
  const rows = await (db as Database)
    .select({ role: applicationRoles.role })
    .from(applicationRoles)
    .where(
      and(
        tenantCondition(tenantId),
        eq(applicationRoles.discordId, discordId),
        isNull(applicationRoles.revokedAt),
      ),
    );
  return rows.map((row) => row.role);
}

export async function getActiveRoleRows(
  db: DbExecutor,
  discordId: string,
  tenantId?: string | null,
): Promise<RoleAssignmentRow[]> {
  return db
    .select()
    .from(applicationRoles)
    .where(
      and(
        tenantCondition(tenantId),
        eq(applicationRoles.discordId, discordId),
        isNull(applicationRoles.revokedAt),
      ),
    );
}

/** Idempotent: assigning a role the account already holds is a no-op. */
export async function assignRole(
  db: DbExecutor,
  input: {
    discordId: string;
    role: AppRole;
    assignedBy: string;
    reason?: string | null;
    tenantId?: string | null;
  },
): Promise<void> {
  const tenantId = input.tenantId ?? currentTenantId();
  await db
    .insert(applicationRoles)
    .values({
      tenantId,
      discordId: input.discordId,
      role: input.role,
      assignedBy: input.assignedBy,
      reason: input.reason ?? null,
    })
    .onConflictDoNothing();
}

export async function revokeRole(
  db: DbExecutor,
  input: {
    discordId: string;
    role: AppRole;
    revokedBy: string;
    reason?: string | null;
    tenantId?: string | null;
  },
): Promise<boolean> {
  const tenantId = input.tenantId ?? currentTenantId();
  const rows = await db
    .update(applicationRoles)
    .set({ revokedAt: new Date(), revokedBy: input.revokedBy, reason: input.reason ?? null })
    .where(
      and(
        tenantCondition(tenantId),
        eq(applicationRoles.discordId, input.discordId),
        eq(applicationRoles.role, input.role),
        isNull(applicationRoles.revokedAt),
      ),
    )
    .returning({ id: applicationRoles.id });
  return rows.length > 0;
}

export async function getPermissionOverrides(
  db: DbExecutor,
  discordId: string,
  tenantId?: string | null,
): Promise<{ permission: string; effect: "allow" | "deny" }[]> {
  const resolved = tenantId === undefined ? currentTenantId() : tenantId;
  return db
    .select({ permission: permissionAssignments.permission, effect: permissionAssignments.effect })
    .from(permissionAssignments)
    .where(
      and(
        resolved ? eq(permissionAssignments.tenantId, resolved) : isNull(permissionAssignments.tenantId),
        eq(permissionAssignments.discordId, discordId),
        isNull(permissionAssignments.revokedAt),
      ),
    );
}

export async function setPermissionOverride(
  db: DbExecutor,
  input: {
    discordId: string;
    permission: string;
    effect: "allow" | "deny";
    assignedBy: string;
    reason?: string | null;
    expiresAt?: Date | null;
    tenantId?: string | null;
  },
): Promise<void> {
  const tenantId = input.tenantId ?? currentTenantId();
  await db
    .update(permissionAssignments)
    .set({ revokedAt: new Date(), revokedBy: input.assignedBy })
    .where(
      and(
        tenantId ? eq(permissionAssignments.tenantId, tenantId) : isNull(permissionAssignments.tenantId),
        eq(permissionAssignments.discordId, input.discordId),
        eq(permissionAssignments.permission, input.permission),
        isNull(permissionAssignments.revokedAt),
      ),
    );
  await db.insert(permissionAssignments).values({
    tenantId,
    discordId: input.discordId,
    permission: input.permission,
    effect: input.effect,
    assignedBy: input.assignedBy,
    reason: input.reason ?? null,
    expiresAt: input.expiresAt ?? null,
  });
}

export async function revokePermissionOverride(
  db: DbExecutor,
  discordId: string,
  permission: string,
  revokedBy: string,
  tenantId?: string | null,
): Promise<boolean> {
  const resolved = tenantId === undefined ? currentTenantId() : tenantId;
  const rows = await db
    .update(permissionAssignments)
    .set({ revokedAt: new Date(), revokedBy })
    .where(
      and(
        resolved ? eq(permissionAssignments.tenantId, resolved) : isNull(permissionAssignments.tenantId),
        eq(permissionAssignments.discordId, discordId),
        eq(permissionAssignments.permission, permission),
        isNull(permissionAssignments.revokedAt),
      ),
    )
    .returning({ id: permissionAssignments.id });
  return rows.length > 0;
}

export interface AdministratorRow {
  discordId: string;
  username: string | null;
  globalName: string | null;
  avatarUrl: string | null;
  roles: AppRole[];
  lastLoginAt: Date | null;
}

/** Every account with an active application role in one tenant. */
export async function listTenantAdministratorsWithProfiles(
  tenantDb: DbExecutor,
  authDb: DbExecutor,
  tenantId: string,
): Promise<AdministratorRow[]> {
  const assignments = await tenantDb
    .select({ discordId: applicationRoles.discordId, role: applicationRoles.role })
    .from(applicationRoles)
    .where(and(eq(applicationRoles.tenantId, tenantId), isNull(applicationRoles.revokedAt)));
  if (assignments.length === 0) return [];
  const profiles = await authDb
    .select({
      discordId: users.discordId,
      username: users.username,
      globalName: users.globalName,
      avatarUrl: users.avatarUrl,
      lastLoginAt: users.lastLoginAt,
    })
    .from(users)
    .where(inArray(users.discordId, [...new Set(assignments.map((row) => row.discordId))]));
  const byDiscordId = new Map<string, AdministratorRow>();
  const profileById = new Map(profiles.map((profile) => [profile.discordId, profile]));
  for (const assignment of assignments) {
    const profile = profileById.get(assignment.discordId);
    const existing = byDiscordId.get(assignment.discordId);
    if (existing) {
      existing.roles.push(assignment.role);
    } else {
      byDiscordId.set(assignment.discordId, {
        discordId: assignment.discordId,
        username: profile?.username ?? null,
        globalName: profile?.globalName ?? null,
        avatarUrl: profile?.avatarUrl ?? null,
        roles: [assignment.role],
        lastLoginAt: profile?.lastLoginAt ?? null,
      });
    }
  }
  return [...byDiscordId.values()];
}

export async function listRoleHistory(
  db: DbExecutor,
  filters: { discordId?: string; page: number; pageSize: number },
): Promise<{ items: RoleAssignmentRow[]; total: number }> {
  const conditions: SQL[] = [tenantCondition(undefined)];
  if (filters.discordId) conditions.push(eq(applicationRoles.discordId, filters.discordId));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(applicationRoles)
      .where(where)
      .orderBy(desc(applicationRoles.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    (db as Database).select({ value: count() }).from(applicationRoles).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/** Returns the distinct accounts that currently hold `role`. */
export async function listDiscordIdsWithRole(db: DbExecutor, role: AppRole): Promise<string[]> {
  const rows = await db
    .select({ discordId: applicationRoles.discordId })
    .from(applicationRoles)
    .where(
      and(tenantCondition(undefined), eq(applicationRoles.role, role), isNull(applicationRoles.revokedAt)),
    );
  return rows.map((row) => row.discordId);
}

export async function findOwnerDiscordIds(db: DbExecutor): Promise<string[]> {
  return listDiscordIdsWithRole(db, "OWNER");
}
