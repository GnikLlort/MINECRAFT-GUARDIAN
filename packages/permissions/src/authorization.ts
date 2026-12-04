import { ForbiddenError, ValidationError, type Logger } from "@guardian/shared";
import {
  assignRole as assignRoleRow,
  getActiveRoles,
  getPermissionOverrides,
  revokePermissionOverride as revokeOverrideRow,
  revokeRole as revokeRoleRow,
  setPermissionOverride as setOverrideRow,
  writeAuditLog,
  type AppRole,
  type Database,
} from "@guardian/database";
import { isOwner } from "./owner.js";
import { PERMISSIONS, ROLE_PERMISSIONS, isPermission, roleRank, type Permission } from "./permissions.js";

interface CachedAccess {
  roles: AppRole[];
  overrides: { permission: string; effect: "allow" | "deny" }[];
  expiresAt: number;
}

/** Optional request context recorded when an authorisation decision is audited. */
export interface AuthorizationContext {
  /** Audits a denial under this action name. Omit to stay silent. */
  action?: string;
  targetType?: string;
  targetId?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AuthorizationServiceOptions {
  /** How long role lookups are cached in this process. */
  cacheTtlMs?: number;
  logger?: Logger;
}

/**
 * The single authorization service of the application.
 *
 * Order of evaluation:
 *   1. The configured owner identity always passes.
 *   2. An explicit `deny` override always blocks.
 *   3. An explicit `allow` override grants.
 *   4. Any held role that lists the permission grants it.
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

  private async load(discordId: string, skipCache = false): Promise<CachedAccess> {
    const now = Date.now();
    if (!skipCache) {
      const cached = this.cache.get(discordId);
      if (cached && cached.expiresAt > now) return cached;
    }
    const [roles, overrides] = await Promise.all([
      getActiveRoles(this.db, discordId),
      getPermissionOverrides(this.db, discordId),
    ]);
    const entry: CachedAccess = { roles, overrides, expiresAt: now + this.cacheTtlMs };
    this.cache.set(discordId, entry);
    return entry;
  }

  async getRoles(discordId: string): Promise<AppRole[]> {
    return (await this.load(discordId)).roles;
  }

  async hasRole(discordId: string, role: AppRole): Promise<boolean> {
    if (role === "OWNER" && this.isOwner(discordId)) return true;
    return (await this.load(discordId)).roles.includes(role);
  }

  /** Highest role rank of the account (0 when it holds no role). */
  async getHighestRank(discordId: string): Promise<number> {
    if (this.isOwner(discordId)) return Number.MAX_SAFE_INTEGER;
    const roles = await this.getRoles(discordId);
    return roles.reduce((max, role) => Math.max(max, roleRank(role)), 0);
  }

  /** Every permission the account currently holds. */
  async getEffectivePermissions(discordId: string): Promise<Permission[]> {
    if (this.isOwner(discordId)) return [...PERMISSIONS];
    const { roles, overrides } = await this.load(discordId);
    const denied = new Set(overrides.filter((o) => o.effect === "deny").map((o) => o.permission));
    const allowed = new Set(overrides.filter((o) => o.effect === "allow").map((o) => o.permission));
    const granted = new Set<Permission>();
    for (const role of roles) for (const permission of ROLE_PERMISSIONS[role]) granted.add(permission);
    for (const permission of allowed) if (isPermission(permission)) granted.add(permission);
    for (const permission of denied) granted.delete(permission as Permission);
    return [...granted];
  }

  /**
   * Returns whether `discordId` may perform `permission`. Never throws for a
   * denial; use `require` when a denial should abort the operation.
   */
  async authorize(discordId: string, permission: Permission, context: AuthorizationContext = {}): Promise<boolean> {
    let allowed: boolean;
    if (this.isOwner(discordId)) {
      allowed = true;
    } else {
      const { roles, overrides } = await this.load(discordId);
      if (overrides.some((o) => o.permission === permission && o.effect === "deny")) {
        allowed = false;
      } else if (overrides.some((o) => o.permission === permission && o.effect === "allow")) {
        allowed = true;
      } else {
        allowed = roles.some((role) => ROLE_PERMISSIONS[role].includes(permission));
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
        metadata: { permission, requestedAction: context.action },
        ipAddress: context.ipAddress ?? null,
        userAgent: context.userAgent ?? null,
      });
      this.logger?.warn({ discordId, permission, action: context.action }, "authorization denied");
    }
    return allowed;
  }

  async authorizeAny(discordId: string, permissions: readonly Permission[]): Promise<boolean> {
    if (this.isOwner(discordId)) return true;
    const effective = new Set(await this.getEffectivePermissions(discordId));
    return permissions.some((permission) => effective.has(permission));
  }

  async authorizeAll(discordId: string, permissions: readonly Permission[]): Promise<boolean> {
    if (this.isOwner(discordId)) return true;
    const effective = new Set(await this.getEffectivePermissions(discordId));
    return permissions.every((permission) => effective.has(permission));
  }

  /** Throws `ForbiddenError` (and audits the denial) when the check fails. */
  async require(discordId: string, permission: Permission, context: AuthorizationContext = {}): Promise<void> {
    if (!(await this.authorize(discordId, permission, context))) {
      throw new ForbiddenError(`Missing permission: ${permission}`);
    }
  }

  /**
   * An actor may only manage accounts of strictly lower rank. The owner can
   * manage everyone; nobody except the owner can manage the owner.
   */
  async assertCanManageTarget(actorId: string, targetId: string): Promise<void> {
    if (this.isOwner(actorId)) return;
    if (this.isOwner(targetId)) throw new ForbiddenError("The owner account cannot be modified");
    const [actorRank, targetRank] = await Promise.all([this.getHighestRank(actorId), this.getHighestRank(targetId)]);
    if (targetRank >= actorRank) {
      throw new ForbiddenError("You cannot manage an account with an equal or higher application role");
    }
  }

  /** Drops cached role data. Called after every role or override change. */
  invalidate(discordId?: string): void {
    if (discordId) this.cache.delete(discordId);
    else this.cache.clear();
  }

  async assignRole(
    input: { discordId: string; role: AppRole; assignedBy: string; reason?: string | null },
    context: AuthorizationContext = {},
  ): Promise<void> {
    if (input.role === "OWNER") {
      throw new ForbiddenError("The OWNER role is immutable and cannot be assigned through the application");
    }
    await assignRoleRow(this.db, input);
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
    const revoked = await revokeRoleRow(this.db, input);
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
    await setOverrideRow(this.db, input);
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
    this.invalidate(input.discordId);
  }

  async revokePermissionOverride(
    input: { discordId: string; permission: Permission; revokedBy: string },
    context: AuthorizationContext = {},
  ): Promise<boolean> {
    if (!isPermission(input.permission)) throw new ValidationError("Unknown permission");
    const revoked = await revokeOverrideRow(this.db, input.discordId, input.permission, input.revokedBy);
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
    this.invalidate(input.discordId);
    return revoked;
  }
}
