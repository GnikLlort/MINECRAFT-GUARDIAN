import { ForbiddenError, ValidationError, type Logger } from "@guardian/shared";
import {
  assignRole as assignRoleRow,
  getActiveRoles,
  getPermissionOverrides,
  getTenantMember,
  isLegacySingleTenant,
  listTenantMembers as listTenantMemberRows,
  revokePermissionOverride as revokeOverrideRow,
  revokeRole as revokeRoleRow,
  revokeTenantMember as revokeTenantMemberRow,
  setPermissionOverride as setOverrideRow,
  upsertTenantMember,
  writeAuditLog,
  type AppRole,
  type Database,
  type TenantMemberRole,
  currentTenantId,
  type TenantMemberRow,
} from "@guardian/database";
import { isOwner } from "./owner.js";
import {
  PERMISSIONS,
  ROLE_PERMISSIONS,
  TENANT_ROLE_PERMISSIONS,
  TENANT_ROLE_METADATA,
  isPermission,
  roleRank,
  tenantRoleRank,
  type Permission,
  type TenantRole,
} from "./permissions.js";

interface CachedAccess {
  tenantRole: TenantRole | null;
  legacyRoles: AppRole[];
  overrides: { permission: string; effect: "allow" | "deny" }[];
  expiresAt: number;
}

/**
 * Optional request context recorded when an authorisation decision is audited.
 * `tenantId` is the tenant the decision applies to; omitting it uses the
 * ambient tenant scope. Neither ever comes from the browser unchecked: the
 * caller resolves the tenant from the session first.
 */
export interface AuthorizationContext {
  action?: string;
  targetType?: string;
  targetId?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  tenantId?: string | null;
}

export interface AuthorizationServiceOptions {
  /** How long role lookups are cached in this process. */
  cacheTtlMs?: number;
  logger?: Logger;
}

/**
 * The single authorization service of the application.
 *
 * Order of evaluation inside a tenant:
 *   1. The account's tenant membership role grants its permission set.
 *   2. An explicit `deny` override always blocks.
 *   3. An explicit `allow` override grants.
 *
 * Inside a tenant the configured platform owner has no implicit power: they
 * must hold a membership, and that membership grants exactly its role. The
 * owner identity only bypasses checks outside a tenant (tests, console
 * tooling, the legacy single-guild mode), where the legacy application roles
 * apply. This is what keeps one customer's server out of another's reach.
 */
export class AuthorizationService {
  private readonly cache = new Map<string, CachedAccess>();
  private readonly cacheTtlMs: number;
  private readonly logger: Logger | undefined;

  constructor(
    private readonly db: Database,
    private readonly ownerDiscordId: string,
    options: AuthorizationServiceOptions = {},
  ) {
    this.cacheTtlMs = options.cacheTtlMs ?? 10_000;
    this.logger = options.logger;
  }

  isOwner(discordUserId: string): boolean {
    return isOwner(discordUserId, this.ownerDiscordId);
  }

  /**
   * Whether the account owns the tenant it is acting in. Outside a tenant
   * (legacy single-server mode) this falls back to the platform owner, which
   * is the historical meaning of "the owner".
   */
  async isTenantOwner(discordUserId: string, tenantId?: string | null): Promise<boolean> {
    const resolved = this.resolveTenant(tenantId);
    if (resolved === null) return this.isOwner(discordUserId);
    return (await this.load(discordUserId, resolved)).tenantRole === "TENANT_OWNER";
  }

  /** Explicit tenant, else the active request/job tenant, else legacy mode. */
  private resolveTenant(tenantId?: string | null): string | null {
    return tenantId ?? currentTenantId();
  }

  private cacheKey(discordId: string, tenantId: string | null): string {
    return `${tenantId ?? "legacy"}:${discordId}`;
  }

  private async load(discordId: string, tenantId: string | null, skipCache = false): Promise<CachedAccess> {
    const now = Date.now();
    const key = this.cacheKey(discordId, tenantId);
    if (!skipCache) {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAt > now) return cached;
    }
    let entry: CachedAccess;
    if (tenantId) {
      const [membership, overrides, legacy] = await Promise.all([
        getTenantMember(this.db, tenantId, discordId),
        getPermissionOverrides(this.db, discordId, tenantId),
        getActiveRoles(this.db, discordId, tenantId),
      ]);
      // Legacy compatibility: before tenant_members were introduced, a
      // single-guild installation stored staff roles in application_roles.
      // That mapping is honoured only while exactly one tenant exists; with
      // two or more, membership is required.
      const legacyRoles =
        !membership &&
        legacy.length === 0 &&
        (await isLegacySingleTenant(this.db)) &&
        !this.isOwner(discordId)
          ? await getActiveRoles(this.db, discordId, null)
          : legacy;
      entry = {
        tenantRole: membership?.role ?? null,
        legacyRoles,
        overrides,
        expiresAt: now + this.cacheTtlMs,
      };
    } else {
      const [legacyRoles, overrides] = await Promise.all([
        getActiveRoles(this.db, discordId, null),
        getPermissionOverrides(this.db, discordId, null),
      ]);
      entry = { tenantRole: null, legacyRoles, overrides, expiresAt: now + this.cacheTtlMs };
    }
    this.cache.set(key, entry);
    return entry;
  }

  /** The tenant role of an account, or null when it has no live membership. */
  async getTenantRole(discordId: string, tenantId?: string | null): Promise<TenantRole | null> {
    const resolved = this.resolveTenant(tenantId);
    if (!resolved) return null;
    return (await this.load(discordId, resolved)).tenantRole;
  }

  async getTenantMembership(discordId: string, tenantId: string): Promise<TenantMemberRow | null> {
    return getTenantMember(this.db, tenantId, discordId);
  }

  async listTenantMembers(tenantId: string): Promise<TenantMemberRow[]> {
    return listTenantMemberRows(this.db, tenantId);
  }

  /**
   * Roles as the legacy `AppRole` union, for display. Inside a tenant this is
   * the mapped tenant role; outside it is the legacy application role list.
   */
  async getRoles(discordId: string, tenantId?: string | null): Promise<AppRole[]> {
    const resolved = this.resolveTenant(tenantId);
    if (resolved) {
      const entry = await this.load(discordId, resolved);
      if (!entry.tenantRole) return entry.legacyRoles;
      switch (entry.tenantRole) {
        case "TENANT_OWNER":
          return ["ADMINISTRATOR"];
        case "TENANT_ADMIN":
          return ["ADMINISTRATOR"];
        case "TENANT_MODERATOR":
          return ["MODERATOR"];
        case "TENANT_VIEWER":
          return ["SUPPORT"];
        default:
          return [];
      }
    }
    return (await this.load(discordId, null)).legacyRoles;
  }

  async hasRole(discordId: string, role: AppRole, tenantId?: string | null): Promise<boolean> {
    if (role === "OWNER" && this.isOwner(discordId) && this.resolveTenant(tenantId) === null) return true;
    return (await this.getRoles(discordId, tenantId)).includes(role);
  }

  /** Highest role rank of the account (0 when it holds no role). */
  async getHighestRank(discordId: string, tenantId?: string | null): Promise<number> {
    const resolved = this.resolveTenant(tenantId);
    if (resolved === null && this.isOwner(discordId)) return Number.MAX_SAFE_INTEGER;
    if (resolved) {
      const entry = await this.load(discordId, resolved);
      const legacyRank = entry.legacyRoles.reduce((max, role) => Math.max(max, roleRank(role)), 0);
      return Math.max(entry.tenantRole ? tenantRoleRank(entry.tenantRole) : 0, legacyRank);
    }
    const roles = (await this.load(discordId, null)).legacyRoles;
    return roles.reduce((max, role) => Math.max(max, roleRank(role)), 0);
  }

  /** Every permission the account currently holds in the given tenant. */
  async getEffectivePermissions(discordId: string, tenantId?: string | null): Promise<Permission[]> {
    const resolved = this.resolveTenant(tenantId);
    // The platform owner is a super-admin only outside a tenant. Inside one,
    // permissions come from the membership like for every other account.
    if (resolved === null && this.isOwner(discordId)) return [...PERMISSIONS];
    const { tenantRole, legacyRoles, overrides } = await this.load(discordId, resolved);
    const denied = new Set(overrides.filter((o) => o.effect === "deny").map((o) => o.permission));
    const allowed = new Set(overrides.filter((o) => o.effect === "allow").map((o) => o.permission));
    const granted = new Set<Permission>();
    if (resolved) {
      if (tenantRole) for (const permission of TENANT_ROLE_PERMISSIONS[tenantRole]) granted.add(permission);
      for (const role of legacyRoles)
        for (const permission of ROLE_PERMISSIONS[role]) granted.add(permission);
    } else {
      for (const role of legacyRoles)
        for (const permission of ROLE_PERMISSIONS[role]) granted.add(permission);
    }
    for (const permission of allowed) if (isPermission(permission)) granted.add(permission);
    for (const permission of denied) granted.delete(permission as Permission);
    return [...granted];
  }

  /**
   * Returns whether `discordId` may perform `permission`. Never throws for a
   * denial; use `require` when a denial should abort the operation.
   */
  async authorize(
    discordId: string,
    permission: Permission,
    context: AuthorizationContext = {},
  ): Promise<boolean> {
    const tenantId = this.resolveTenant(context.tenantId);
    let allowed: boolean;
    if (tenantId === null && this.isOwner(discordId)) {
      allowed = true;
    } else {
      const { tenantRole, legacyRoles, overrides } = await this.load(discordId, tenantId);
      if (overrides.some((o) => o.permission === permission && o.effect === "deny")) {
        allowed = false;
      } else if (overrides.some((o) => o.permission === permission && o.effect === "allow")) {
        allowed = true;
      } else if (tenantId) {
        allowed =
          (tenantRole ? TENANT_ROLE_PERMISSIONS[tenantRole].includes(permission) : false) ||
          legacyRoles.some((role) => ROLE_PERMISSIONS[role].includes(permission));
      } else {
        allowed = legacyRoles.some((role) => ROLE_PERMISSIONS[role].includes(permission));
      }
    }
    if (!allowed && context.action) {
      await writeAuditLog(this.db, {
        actorId: discordId,
        actorType: "discord_user",
        action: "authorization.denied",
        targetType: context.targetType ?? "permission",
        targetId: context.targetId ?? permission,
        result: "failure",
        metadata: { permission, requestedAction: context.action, tenantId: tenantId ?? null },
        ipAddress: context.ipAddress ?? null,
        userAgent: context.userAgent ?? null,
      });
      this.logger?.warn({ discordId, permission, action: context.action, tenantId }, "authorization denied");
    }
    return allowed;
  }

  async authorizeAny(
    discordId: string,
    permissions: readonly Permission[],
    tenantId?: string | null,
  ): Promise<boolean> {
    if (this.resolveTenant(tenantId) === null && this.isOwner(discordId)) return true;
    const effective = new Set(await this.getEffectivePermissions(discordId, tenantId));
    return permissions.some((permission) => effective.has(permission));
  }

  async authorizeAll(
    discordId: string,
    permissions: readonly Permission[],
    tenantId?: string | null,
  ): Promise<boolean> {
    if (this.resolveTenant(tenantId) === null && this.isOwner(discordId)) return true;
    const effective = new Set(await this.getEffectivePermissions(discordId, tenantId));
    return permissions.every((permission) => effective.has(permission));
  }

  /** Throws `ForbiddenError` (and audits the denial) when the check fails. */
  async require(
    discordId: string,
    permission: Permission,
    context: AuthorizationContext = {},
  ): Promise<void> {
    if (!(await this.authorize(discordId, permission, context))) {
      throw new ForbiddenError(`Missing permission: ${permission}`);
    }
  }

  /**
   * An actor may only manage accounts of strictly lower rank. Inside a tenant
   * the platform owner has no special standing; outside one (legacy mode) the
   * platform owner can manage everyone and cannot be managed.
   */
  async assertCanManageTarget(actorId: string, targetId: string, tenantId?: string | null): Promise<void> {
    const resolved = this.resolveTenant(tenantId);
    if (resolved === null && this.isOwner(actorId)) return;
    if (resolved === null && this.isOwner(targetId)) {
      throw new ForbiddenError("The platform owner account cannot be modified");
    }
    const [actorRank, targetRank] = await Promise.all([
      this.getHighestRank(actorId, tenantId),
      this.getHighestRank(targetId, tenantId),
    ]);
    if (targetRank >= actorRank) {
      throw new ForbiddenError("You cannot manage an account with an equal or higher role");
    }
  }

  /** Drops cached role data. Called after every role or membership change. */
  invalidate(discordId?: string, tenantId?: string | null): void {
    if (discordId && tenantId !== undefined) {
      this.cache.delete(this.cacheKey(discordId, tenantId));
      return;
    }
    if (discordId) {
      for (const key of [...this.cache.keys()]) if (key.endsWith(`:${discordId}`)) this.cache.delete(key);
      return;
    }
    this.cache.clear();
  }

  /**
   * Grants a tenant membership role. Only tenant roles are assignable here;
   * TENANT_OWNER is established from Discord guild ownership and can also be
   * granted by the platform owner, never by another tenant administrator.
   */
  async assignTenantMember(
    input: {
      tenantId: string;
      discordId: string;
      role: TenantMemberRole;
      grantedBy: string;
      reason?: string | null;
      source?: TenantMemberRow["source"];
    },
    context: AuthorizationContext = {},
  ): Promise<TenantMemberRow> {
    if (!Object.hasOwn(TENANT_ROLE_METADATA, input.role)) {
      throw new ValidationError("Unknown tenant role");
    }
    if (!this.isOwner(input.grantedBy)) {
      const actorRole = await this.getTenantRole(input.grantedBy, input.tenantId);
      if (actorRole !== "TENANT_OWNER") {
        throw new ForbiddenError("Only the tenant owner can manage tenant roles");
      }
      if (input.role === "TENANT_OWNER") {
        throw new ForbiddenError("Tenant ownership cannot be granted by a tenant administrator");
      }
    }
    const row = await upsertTenantMember(this.db, {
      tenantId: input.tenantId,
      discordId: input.discordId,
      role: input.role,
      grantedBy: input.grantedBy,
      reason: input.reason ?? null,
      source: input.source ?? "manual",
      verified: true,
    });
    await writeAuditLog(this.db, {
      actorId: input.grantedBy,
      actorType: "discord_user",
      action: "tenant.member.assigned",
      targetType: "user",
      targetId: input.discordId,
      result: "success",
      metadata: { role: input.role, tenantId: input.tenantId, reason: input.reason ?? null },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId, input.tenantId);
    return row;
  }

  async revokeTenantMember(
    input: { tenantId: string; discordId: string; revokedBy: string; reason?: string | null },
    context: AuthorizationContext = {},
  ): Promise<boolean> {
    const target = await getTenantMember(this.db, input.tenantId, input.discordId);
    if (!target) return false;
    if (!this.isOwner(input.revokedBy)) {
      const actorRole = await this.getTenantRole(input.revokedBy, input.tenantId);
      if (actorRole !== "TENANT_OWNER") {
        throw new ForbiddenError("Only the tenant owner can manage tenant roles");
      }
      if (target.role === "TENANT_OWNER") {
        throw new ForbiddenError("The tenant owner cannot be removed by another administrator");
      }
    }
    const revoked = await revokeTenantMemberRow(this.db, {
      tenantId: input.tenantId,
      discordId: input.discordId,
      revokedBy: input.revokedBy,
      reason: input.reason ?? null,
    });
    await writeAuditLog(this.db, {
      actorId: input.revokedBy,
      actorType: "discord_user",
      action: "tenant.member.revoked",
      targetType: "user",
      targetId: input.discordId,
      result: revoked ? "success" : "failure",
      metadata: { role: target.role, tenantId: input.tenantId, reason: input.reason ?? null },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId, input.tenantId);
    return revoked;
  }

  /* ---------------------------------------------------------------------- */
  /* Legacy role assignment (platform / pre-migration installs)              */
  /* ---------------------------------------------------------------------- */

  async assignRole(
    input: { discordId: string; role: AppRole; assignedBy: string; reason?: string | null },
    context: AuthorizationContext = {},
  ): Promise<void> {
    if (input.role === "OWNER") {
      throw new ForbiddenError("The OWNER role is immutable and cannot be assigned through the application");
    }
    await assignRoleRow(this.db, { ...input, tenantId: context.tenantId ?? null });
    await writeAuditLog(this.db, {
      actorId: input.assignedBy,
      actorType: "discord_user",
      action: "role.assigned",
      targetType: "user",
      targetId: input.discordId,
      result: "success",
      metadata: { role: input.role, reason: input.reason ?? null },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId);
  }

  async revokeRole(
    input: { discordId: string; role: AppRole; revokedBy: string; reason?: string | null },
    context: AuthorizationContext = {},
  ): Promise<boolean> {
    if (input.role === "OWNER") {
      throw new ForbiddenError("The OWNER role is immutable and cannot be revoked through the application");
    }
    const revoked = await revokeRoleRow(this.db, { ...input, tenantId: context.tenantId ?? null });
    await writeAuditLog(this.db, {
      actorId: input.revokedBy,
      actorType: "discord_user",
      action: "role.revoked",
      targetType: "user",
      targetId: input.discordId,
      result: revoked ? "success" : "failure",
      metadata: { role: input.role, reason: input.reason ?? null, revoked },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId);
    return revoked;
  }

  async setPermissionOverride(
    input: {
      discordId: string;
      permission: Permission;
      effect: "allow" | "deny";
      assignedBy: string;
      reason?: string | null;
      expiresAt?: Date | null;
    },
    context: AuthorizationContext = {},
  ): Promise<void> {
    if (!isPermission(input.permission)) throw new ValidationError("Unknown permission");
    if (input.permission === "owner.manage" || input.permission === "administrators.manage") {
      throw new ForbiddenError("Owner-only permissions cannot be granted through an override");
    }
    if (this.isOwner(input.discordId) && input.effect === "deny") {
      throw new ForbiddenError("The owner cannot be restricted by a permission override");
    }
    await setOverrideRow(this.db, { ...input, tenantId: context.tenantId ?? null });
    await writeAuditLog(this.db, {
      actorId: input.assignedBy,
      actorType: "discord_user",
      action: "permission.override_set",
      targetType: "user",
      targetId: input.discordId,
      result: "success",
      metadata: { permission: input.permission, effect: input.effect, reason: input.reason ?? null },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId, context.tenantId ?? null);
  }

  async revokePermissionOverride(
    input: { discordId: string; permission: Permission; revokedBy: string },
    context: AuthorizationContext = {},
  ): Promise<boolean> {
    if (!isPermission(input.permission)) throw new ValidationError("Unknown permission");
    const revoked = await revokeOverrideRow(
      this.db,
      input.discordId,
      input.permission,
      input.revokedBy,
      context.tenantId ?? null,
    );
    await writeAuditLog(this.db, {
      actorId: input.revokedBy,
      actorType: "discord_user",
      action: "permission.override_revoked",
      targetType: "user",
      targetId: input.discordId,
      result: revoked ? "success" : "failure",
      metadata: { permission: input.permission },
      ipAddress: context.ipAddress ?? null,
      userAgent: context.userAgent ?? null,
    });
    this.invalidate(input.discordId, context.tenantId ?? null);
    return revoked;
  }
}
