import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { OAUTH_STATE_TTL_MS } from "@guardian/config";
import {
  consumeOAuthState,
  createOAuthState,
  createSession,
  findActiveSessionByTokenHash,
  getTenantByGuildId,
  getTenantMember,
  isLegacySingleTenant,
  listTenants as listAllTenants,
  getUserByDiscordId,
  listActiveSessionsForDiscordId,
  listTenantMembershipsForUser,
  markUserLogin,
  revokeSession,
  revokeSessionsForDiscordId,
  setSessionTenant,
  updateTenant,
  upsertDiscordUser,
  upsertTenantMember,
  writeAuditLog,
  type AppRole,
  type Database,
  type SessionRow,
  type TenantRow,
  type UserRow,
} from "@guardian/database";
import type { DiscordOAuthClient } from "@guardian/discord";
import {
  AuthorizationService,
  TENANT_ROLE_PERMISSIONS,
  type Permission,
  type TenantRole,
} from "@guardian/permissions";
import { ForbiddenError, UnauthorizedError, ValidationError, type Logger } from "@guardian/shared";

/** Permission every dashboard page and API route requires at minimum. */
export const DASHBOARD_VIEW_PERMISSION = "dashboard.view" satisfies Permission;

export interface AuthServiceOptions {
  db: Database;
  oauth: DiscordOAuthClient;
  authz: AuthorizationService;
  logger: Logger;
  guildId: string;
  ownerDiscordId: string;
  sessionTtlMs: number;
}

export interface AccessibleTenant {
  tenant: TenantRow;
  /** Role in that tenant. Tenant access always requires a membership. */
  role: TenantRole | null;
  source: "membership";
}

export interface AuthenticatedSession {
  session: SessionRow;
  user: UserRow;
  roles: AppRole[];
  isOwner: boolean;
  permissions: Permission[];
  /** Every tenant this account may open, most recently used first is not tracked here. */
  tenants: AccessibleTenant[];
}

/** A session plus the tenant it is acting in for this request. */
export interface TenantSession extends AuthenticatedSession {
  tenant: TenantRow | null;
  tenantRole: TenantRole | null;
}

const MANAGE_GUILD_BIT = 1n << 5n;

function hasManageGuild(permissions: string): boolean {
  try {
    return (BigInt(permissions) & MANAGE_GUILD_BIT) === MANAGE_GUILD_BIT;
  } catch {
    return false;
  }
}

export interface LoginResult {
  /** Raw session token. Only its SHA-256 hash is stored; the cookie carries this value. */
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
  redirectPath: string;
  session: AuthenticatedSession;
}

/** SHA-256 of a raw token. Used for both OAuth state and session tokens. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time string comparison that does not leak the length through early exit. */
export function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) {
    // Compare something of equal length so the work is constant, then fail.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/**
 * Keeps only same-origin relative paths so the login flow cannot be used as
 * an open redirect. Anything else falls back to the dashboard root.
 */
export function sanitizeRedirectPath(value: string | null | undefined): string {
  if (typeof value !== "string") return "/";
  const path = value.trim();
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    path.startsWith("/\\") ||
    path.includes("\n") ||
    path.includes("\r")
  ) {
    return "/";
  }
  return path.slice(0, 512);
}

/**
 * Dashboard authentication: Discord OAuth2 Authorization Code flow, server-side
 * sessions and CSRF tokens.
 *
 * Security properties:
 *   - `state` is random, single-use (consumed atomically) and expires after
 *     ten minutes; only its hash is stored;
 *   - the OAuth access token is used to read the user and the guild member
 *     once and is then revoked; it is never persisted;
 *   - access requires guild membership and the `dashboard.view` permission
 *     (or the immutable owner identity);
 *   - the session token is random and only its hash is stored; lookups slide
 *     the expiry forward;
 *   - every mutation route must present the session's CSRF token, compared in
 *     constant time.
 */
export class AuthService {
  constructor(private readonly options: AuthServiceOptions) {}

  /** Starts a login. The caller redirects the browser to `authorizationUrl`. */
  async beginLogin(
    input: { redirectPath?: string | null; ipAddress?: string | null } = {},
  ): Promise<{ state: string; authorizationUrl: string }> {
    const state = randomBytes(32).toString("base64url");
    await createOAuthState(this.options.db, {
      stateHash: hashToken(state),
      purpose: "dashboard_login",
      redirectPath: sanitizeRedirectPath(input.redirectPath),
      ipAddress: input.ipAddress ?? null,
      ttlMs: OAUTH_STATE_TTL_MS,
    });
    return { state, authorizationUrl: this.options.oauth.getAuthorizationUrl(state) };
  }

  /**
   * Finishes a login from the OAuth2 callback. Throws `UnauthorizedError` for
   * an invalid or expired state and `ForbiddenError` when the account may not
   * use the dashboard. Every failure is audited.
   */
  async completeLogin(input: {
    state: string;
    code: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<LoginResult> {
    const { db, oauth, authz, logger } = this.options;
    if (typeof input.state !== "string" || input.state.length < 16)
      throw new UnauthorizedError("Invalid login state");
    if (typeof input.code !== "string" || input.code.length === 0)
      throw new ValidationError("Missing authorization code");

    const stateRow = await consumeOAuthState(db, hashToken(input.state));
    if (!stateRow || stateRow.purpose !== "dashboard_login") {
      await this.audit("auth.login", null, "failure", { reason: "invalid_state" });
      throw new UnauthorizedError("Invalid or expired login state");
    }
    if (stateRow.ipAddress && input.ipAddress && stateRow.ipAddress !== input.ipAddress) {
      // Not fatal (mobile networks change addresses) but worth recording.
      logger.warn({ stateId: stateRow.id }, "OAuth state used from a different IP address");
    }

    let token;
    let profile;
    let guilds: Awaited<ReturnType<DiscordOAuthClient["getCurrentUserGuilds"]>> = [];
    try {
      token = await oauth.exchangeCode(input.code);
      profile = await oauth.getCurrentUser(token.accessToken);
      guilds = await oauth.getCurrentUserGuilds(token.accessToken).catch((error: unknown) => {
        // A user may decline the `guilds` scope; login still works and the
        // server switcher then shows only explicitly granted memberships.
        logger.warn({ err: error }, "Discord guild list unavailable during login");
        return [];
      });
    } catch (error) {
      await this.audit("auth.login", null, "failure", { reason: "oauth_error", stateId: stateRow.id });
      throw error;
    } finally {
      if (token) {
        await oauth.revokeToken(token.accessToken).catch(() => {
          logger.warn({ stateId: stateRow.id }, "Discord token revocation failed");
        });
      }
    }

    const user = await upsertDiscordUser(db, {
      discordId: profile.id,
      username: profile.username,
      globalName: profile.globalName,
      avatarUrl: profile.avatarUrl,
    });
    const isOwner = profile.id === this.options.ownerDiscordId;
    await this.syncGuildOwnership(profile.id, guilds);
    const tenants = await this.listAccessibleTenants(profile.id);
    const defaultTenant = tenants[0]?.tenant ?? null;
    const permissions = defaultTenant
      ? await authz.getEffectivePermissions(profile.id, defaultTenant.id)
      : isOwner
        ? [...(await authz.getEffectivePermissions(profile.id))]
        : [];
    const roles = defaultTenant ? await authz.getRoles(profile.id, defaultTenant.id) : [];

    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const session = await createSession(db, {
      tokenHash: hashToken(sessionToken),
      userId: user.id,
      discordId: profile.id,
      csrfToken,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent?.slice(0, 500) ?? null,
      ttlMs: this.options.sessionTtlMs,
      tenantId: defaultTenant?.id ?? null,
    });
    await markUserLogin(db, profile.id);
    await this.audit("auth.login", profile.id, "success", {
      sessionId: session.id,
      roles,
      isOwner,
      tenantCount: tenants.length,
    });

    return {
      sessionToken,
      csrfToken,
      expiresAt: session.expiresAt,
      redirectPath: sanitizeRedirectPath(stateRow.redirectPath),
      session: { session, user, roles, isOwner, permissions, tenants },
    };
  }

  /**
   * Starts the OAuth2 step of member verification. The state row is bound to
   * the verification session, so the callback cannot be pointed at another
   * member's link. The link token itself is not stored: it stays in the
   * member's HttpOnly cookie.
   */
  async beginMemberVerification(input: {
    token: string;
    verificationSessionId: string;
    ipAddress?: string | null;
  }): Promise<{ state: string; authorizationUrl: string }> {
    if (typeof input.token !== "string" || input.token.length < 16)
      throw new ValidationError("Invalid verification link");
    const state = randomBytes(32).toString("base64url");
    await createOAuthState(this.options.db, {
      stateHash: hashToken(state),
      purpose: "verification",
      redirectPath: "/verify",
      verificationSessionId: input.verificationSessionId,
      ipAddress: input.ipAddress ?? null,
      ttlMs: OAUTH_STATE_TTL_MS,
    });
    return { state, authorizationUrl: this.options.oauth.getAuthorizationUrl(state) };
  }

  /**
   * Finishes the OAuth2 step of member verification and hands the proven
   * Discord identity to `onIdentity`. `token` is the member's link token (from
   * the cookie); the handler must check that it belongs to the verification
   * session named by the state. The access token is revoked at once and is
   * never persisted.
   */
  async completeMemberVerification(input: {
    state: string;
    code: string;
    token: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    onIdentity: (identity: {
      token: string;
      verificationSessionId: string;
      discordUserId: string;
      ipAddress: string | null;
      userAgent: string | null;
    }) => Promise<unknown>;
  }): Promise<unknown> {
    const { db, oauth } = this.options;
    const invalid = new UnauthorizedError("Invalid or expired verification state");
    if (typeof input.state !== "string" || input.state.length < 16) throw invalid;
    if (typeof input.code !== "string" || input.code.length === 0)
      throw new ValidationError("Missing authorization code");
    if (typeof input.token !== "string" || input.token.length < 16) {
      await this.audit("verification.oauth", null, "failure", { reason: "missing_link_cookie" });
      throw invalid;
    }

    const stateRow = await consumeOAuthState(db, hashToken(input.state));
    if (!stateRow || stateRow.purpose !== "verification" || !stateRow.verificationSessionId) {
      await this.audit("verification.oauth", null, "failure", { reason: "invalid_state" });
      throw invalid;
    }

    let accessToken: Awaited<ReturnType<DiscordOAuthClient["exchangeCode"]>> | undefined;
    try {
      accessToken = await oauth.exchangeCode(input.code);
      const profile = await oauth.getCurrentUser(accessToken.accessToken);
      const result = await input.onIdentity({
        token: input.token,
        verificationSessionId: stateRow.verificationSessionId,
        discordUserId: profile.id,
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
      });
      await this.audit("verification.oauth", profile.id, "success", { stateId: stateRow.id });
      return result;
    } catch (error) {
      await this.audit("verification.oauth", null, "failure", {
        reason: "oauth_error",
        stateId: stateRow.id,
      });
      throw error;
    } finally {
      if (accessToken) {
        await oauth.revokeToken(accessToken.accessToken).catch(() => {
          this.options.logger.warn({ stateId: stateRow.id }, "Discord token revocation failed");
        });
      }
    }
  }

  /**
   * Development-only sign-in that skips Discord OAuth2. It is refused unless
   * the caller passes `allow` (derived from `AUTH_DEV_BYPASS`) and the process
   * is not a production build.
   */
  async devLogin(input: {
    discordId: string;
    allow: boolean;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<LoginResult> {
    if (!input.allow || process.env.NODE_ENV === "production") {
      throw new ForbiddenError("The development sign-in bypass is disabled");
    }
    if (!/^\d{17,20}$/.test(input.discordId))
      throw new ValidationError("discordId must be a Discord snowflake");
    const { db, authz } = this.options;
    const isOwner = input.discordId === this.options.ownerDiscordId;
    const tenants = await this.listAccessibleTenants(input.discordId);
    const defaultTenant = tenants[0]?.tenant ?? null;
    const permissions = defaultTenant
      ? await authz.getEffectivePermissions(input.discordId, defaultTenant.id)
      : isOwner
        ? await authz.getEffectivePermissions(input.discordId)
        : [];
    if (!isOwner && !permissions.includes(DASHBOARD_VIEW_PERMISSION) && tenants.length === 0) {
      await this.audit("auth.dev_login", input.discordId, "failure", { reason: "no_dashboard_access" });
      throw new ForbiddenError("Dashboard access requires a staff role");
    }
    const user = await upsertDiscordUser(db, { discordId: input.discordId });
    const sessionToken = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(32).toString("base64url");
    const session = await createSession(db, {
      tokenHash: hashToken(sessionToken),
      userId: user.id,
      discordId: input.discordId,
      csrfToken,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent?.slice(0, 500) ?? null,
      ttlMs: this.options.sessionTtlMs,
      tenantId: defaultTenant?.id ?? null,
    });
    await markUserLogin(db, input.discordId);
    await this.audit("auth.dev_login", input.discordId, "success", { sessionId: session.id, isOwner });
    return {
      sessionToken,
      csrfToken,
      expiresAt: session.expiresAt,
      redirectPath: "/",
      session: {
        session,
        user,
        roles: defaultTenant ? await authz.getRoles(input.discordId, defaultTenant.id) : [],
        isOwner,
        permissions,
        tenants,
      },
    };
  }

  /**
   * Makes the Discord guild owner a TENANT_OWNER and keeps the tenant's copy of
   * the guild profile current. Ownership is the only role Discord itself can
   * prove, so it is the only membership granted automatically.
   */
  private async syncGuildOwnership(
    discordId: string,
    guilds: Awaited<ReturnType<DiscordOAuthClient["getCurrentUserGuilds"]>>,
  ): Promise<void> {
    for (const guild of guilds) {
      const tenant = await getTenantByGuildId(this.options.db, guild.id);
      if (!tenant || tenant.status === "deleted") continue;
      if (tenant.name !== guild.name || tenant.iconUrl !== guild.iconUrl) {
        await updateTenant(this.options.db, tenant.id, { name: guild.name, iconUrl: guild.iconUrl });
      }
      const eligible =
        guild.owner || (tenant.guildOwnerDiscordId === discordId && hasManageGuild(guild.permissions));
      if (!eligible) continue;
      const existing = await getTenantMember(this.options.db, tenant.id, discordId);
      if (existing) continue;
      await upsertTenantMember(this.options.db, {
        tenantId: tenant.id,
        discordId,
        role: "TENANT_OWNER",
        source: "discord_permission",
        grantedBy: "discord",
        reason: "Discord guild ownership",
        verified: true,
      });
    }
  }

  /** Every tenant the account can open. The platform owner sees all of them. */
  async listAccessibleTenants(discordId: string): Promise<AccessibleTenant[]> {
    // Being the platform owner grants access to /platform, not to a tenant's
    // dashboard. Tenant access always comes from a membership row, so the
    // operator cannot read or act inside a customer's server.
    const memberships = await listTenantMembershipsForUser(this.options.db, discordId);
    const accessible = memberships
      .filter((row) => row.tenant.status !== "deleted")
      .map((row) => ({
        tenant: row.tenant,
        role: row.role as TenantRole,
        source: "membership" as const,
      }));
    if (accessible.length === 0 && (await isLegacySingleTenant(this.options.db))) {
      // Legacy single-guild compatibility: staff roles live in application_roles
      // and there is exactly one server. Migration 0004 normally creates the
      // membership; this keeps an un-migrated installation usable.
      const { items } = await listAllTenants(this.options.db, { pageSize: 10 });
      const tenant = items.find((entry) => entry.guildId === this.options.guildId) ?? items[0] ?? null;
      if (tenant) return [{ tenant, role: null, source: "membership" }];
    }
    return accessible;
  }

  /**
   * Binds a session to one tenant after re-validating membership server side.
   * `requestedTenantId` comes from the tenant cookie or the URL, never from a
   * Discord guild id supplied by the browser.
   */
  async resolveTenant(
    session: AuthenticatedSession,
    requestedTenantId?: string | null,
  ): Promise<TenantSession> {
    const tenants =
      session.tenants.length > 0 ? session.tenants : await this.listAccessibleTenants(session.user.discordId);
    const selected =
      (requestedTenantId ? tenants.find((entry) => entry.tenant.id === requestedTenantId) : undefined) ??
      (session.session.tenantId
        ? tenants.find((entry) => entry.tenant.id === session.session.tenantId)
        : undefined) ??
      tenants[0] ??
      null;

    if (!selected) {
      return { ...session, tenants, tenant: null, tenantRole: null, permissions: [] };
    }

    const permissions = await this.options.authz.getEffectivePermissions(
      session.user.discordId,
      selected.tenant.id,
    );
    const roles = await this.options.authz.getRoles(session.user.discordId, selected.tenant.id);
    if (selected.tenant.id !== session.session.tenantId) {
      await setSessionTenant(this.options.db, session.session.id, selected.tenant.id).catch(() => undefined);
    }
    return {
      ...session,
      session: { ...session.session, tenantId: selected.tenant.id },
      tenants,
      tenant: selected.tenant,
      tenantRole: selected.role ?? null,
      roles,
      permissions,
    };
  }

  /** Resolves a session token. Returns null for missing, expired or revoked sessions. */
  async authenticate(sessionToken: string | null | undefined): Promise<AuthenticatedSession | null> {
    if (typeof sessionToken !== "string" || sessionToken.length < 16) return null;
    const { db, authz } = this.options;
    const session = await findActiveSessionByTokenHash(
      db,
      hashToken(sessionToken),
      this.options.sessionTtlMs,
    );
    if (!session) return null;
    const user = await getUserByDiscordId(db, session.discordId);
    if (!user || user.deletedAt) return null;
    const isOwner = session.discordId === this.options.ownerDiscordId;
    const tenants = await this.listAccessibleTenants(session.discordId);
    const activeTenantId =
      tenants.find((entry) => entry.tenant.id === session.tenantId)?.tenant.id ??
      tenants[0]?.tenant.id ??
      null;
    const [roles, permissions] = activeTenantId
      ? await Promise.all([
          authz.getRoles(session.discordId, activeTenantId),
          authz.getEffectivePermissions(session.discordId, activeTenantId),
        ])
      : [[], isOwner ? await authz.getEffectivePermissions(session.discordId) : []];
    return { session, user, roles, isOwner, permissions, tenants };
  }

  async requireSession(sessionToken: string | null | undefined): Promise<AuthenticatedSession> {
    const session = await this.authenticate(sessionToken);
    if (!session) throw new UnauthorizedError("Authentication required");
    return session;
  }

  /** Throws unless the session holds `permission` (the platform owner always does). */
  requirePermission(session: AuthenticatedSession, permission: Permission): void {
    if (session.permissions.includes(permission)) return;
    throw new ForbiddenError("You do not have permission to perform this action");
  }

  /** Tenant role → permissions, without a database round trip. */
  static permissionsForTenantRole(role: TenantRole): readonly Permission[] {
    return TENANT_ROLE_PERMISSIONS[role];
  }

  /** Throws unless the request carries the session's CSRF token. */
  verifyCsrf(session: AuthenticatedSession, provided: string | null | undefined): void {
    if (typeof provided !== "string" || !constantTimeEquals(session.session.csrfToken, provided)) {
      throw new ForbiddenError("Invalid CSRF token");
    }
  }

  async logout(sessionToken: string | null | undefined): Promise<boolean> {
    const session = await this.authenticate(sessionToken);
    if (!session) return false;
    const revoked = await revokeSession(this.options.db, session.session.id, "logout");
    await this.audit("auth.logout", session.session.discordId, "success", { sessionId: session.session.id });
    return revoked;
  }

  /** Revokes every session of one account. Used when roles change or on request. */
  async revokeAllSessions(discordId: string, actorId: string, reason: string): Promise<number> {
    const count = await revokeSessionsForDiscordId(this.options.db, discordId, reason);
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: actorId === discordId ? "discord_user" : "console",
      action: "auth.sessions_revoked",
      targetType: "user",
      targetId: discordId,
      result: "success",
      metadata: { reason, count },
    });
    return count;
  }

  listSessions(discordId: string): Promise<SessionRow[]> {
    return listActiveSessionsForDiscordId(this.options.db, discordId);
  }

  private async audit(
    action: string,
    discordId: string | null,
    result: "success" | "failure",
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await writeAuditLog(this.options.db, {
      actorId: discordId ?? "anonymous",
      actorType: discordId ? "discord_user" : "anonymous",
      action,
      targetType: discordId ? "user" : undefined,
      targetId: discordId ?? undefined,
      result,
      metadata,
    }).catch((error: unknown) =>
      this.options.logger.error({ err: error, action }, "writing the auth audit event failed"),
    );
  }
}
