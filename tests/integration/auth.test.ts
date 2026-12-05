import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { auditLogs, dashboardSessions, oauthStates, users, type Database } from "@guardian/database";
import { DiscordOAuthClient } from "@guardian/discord";
import { AuthorizationService, bootstrapOwner } from "@guardian/permissions";
import {
  ExternalServiceError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
  createLogger,
} from "@guardian/shared";
import {
  AuthService,
  constantTimeEquals,
  hashToken,
  sanitizeRedirectPath,
} from "../../apps/dashboard/src/server/auth.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const SUPPORT = "300000000000000003";
const MEMBER = "500000000000000005";
const GUILD = "900000000000000001";
const REDIRECT = "https://guardian.example.com/api/auth/callback";
const SESSION_TTL_MS = 3_600_000;

const logger = createLogger({ service: "auth-test", level: "fatal" });

interface OAuthBehaviour {
  /** Which account the fake Discord returns. */
  userId: string;
  member: boolean;
  /** When set, the token endpoint answers with this status. */
  tokenStatus: number;
  revoked: string[];
  revokeFailure?: "network" | "http";
}

let testDb: TestDatabase;
let db: Database;
let authz: AuthorizationService;
let auth: AuthService;
let oauth: OAuthBehaviour;
let fetchCalls: { url: string; init: RequestInit | undefined }[];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  oauth = { userId: SUPPORT, member: true, tokenStatus: 200, revoked: [] };
  fetchCalls = [];
  const client = new DiscordOAuthClient({
    clientId: "123456789012345678",
    clientSecret: "client-secret-value-for-tests",
    redirectUri: REDIRECT,
    fetchImpl: async (input, init) => {
      const url = String(input);
      fetchCalls.push({ url, init });
      if (url.endsWith("/oauth2/token")) {
        if (oauth.tokenStatus !== 200) return json({ error: "invalid_grant" }, oauth.tokenStatus);
        return json({
          access_token: "access-token",
          expires_in: 604800,
          scope: "identify",
          token_type: "Bearer",
        });
      }
      if (url.endsWith("/oauth2/token/revoke")) {
        if (oauth.revokeFailure === "network") throw new Error("sensitive access-token");
        if (oauth.revokeFailure === "http") return json({}, 503);
        oauth.revoked.push(String((init?.body as URLSearchParams).get("token")));
        return json({}, 200);
      }
      if (url.endsWith("/users/@me/guilds")) {
        return json([
          { id: GUILD, name: "Test Guild", icon: null, owner: oauth.userId === OWNER, permissions: "32" },
        ]);
      }
      if (url.endsWith("/users/@me")) {
        return json({ id: oauth.userId, username: "staff", global_name: "Staff Member", avatar: "hash" });
      }
      if (url.includes("/users/@me/guilds/")) {
        return oauth.member
          ? json({ roles: ["1"], nick: null, joined_at: "2026-01-01T00:00:00.000Z", pending: false })
          : json({}, 404);
      }
      return json({}, 404);
    },
  });
  authz = new AuthorizationService(db, OWNER, { cacheTtlMs: 0 });
  auth = new AuthService({
    db,
    oauth: client,
    authz,
    logger,
    guildId: GUILD,
    ownerDiscordId: OWNER,
    sessionTtlMs: SESSION_TTL_MS,
  });
});

async function login(
  overrides: { redirectPath?: string } = {},
): Promise<Awaited<ReturnType<AuthService["completeLogin"]>>> {
  const started = await auth.beginLogin({
    redirectPath: overrides.redirectPath ?? "/",
    ipAddress: "203.0.113.10",
  });
  const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
  return auth.completeLogin({ state, code: "auth-code", ipAddress: "203.0.113.10", userAgent: "vitest" });
}

describe("pure helpers", () => {
  it("sanitises redirect paths", () => {
    expect(sanitizeRedirectPath("/moderation?case=1")).toBe("/moderation?case=1");
    expect(sanitizeRedirectPath("  /security  ")).toBe("/security");
    expect(sanitizeRedirectPath("//evil.example.com")).toBe("/");
    expect(sanitizeRedirectPath("/\\evil.example.com")).toBe("/");
    expect(sanitizeRedirectPath("https://evil.example.com/x")).toBe("/");
    expect(sanitizeRedirectPath("/ok\nSet-Cookie: x=1")).toBe("/");
    expect(sanitizeRedirectPath(null)).toBe("/");
    expect(sanitizeRedirectPath(undefined)).toBe("/");
    expect(sanitizeRedirectPath(`/${"a".repeat(600)}`)).toHaveLength(512);
  });

  it("compares in constant time and hashes tokens", () => {
    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abd")).toBe(false);
    expect(constantTimeEquals("abc", "abcd")).toBe(false);
    expect(constantTimeEquals("", "")).toBe(true);
    expect(hashToken("token")).toMatch(/^[0-9a-f]{64}$/);
    expect(hashToken("token")).toBe(hashToken("token"));
    expect(hashToken("token")).not.toBe(hashToken("token2"));
  });
});

describe("beginLogin", () => {
  it("stores only the hash of a single-use state", async () => {
    const started = await auth.beginLogin({ redirectPath: "/moderation", ipAddress: "203.0.113.10" });
    const url = new URL(started.authorizationUrl);
    expect(url.searchParams.get("state")).toBe(started.state);
    expect(started.state.length).toBeGreaterThanOrEqual(32);

    const rows = await db.select().from(oauthStates);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stateHash: hashToken(started.state),
      purpose: "dashboard_login",
      redirectPath: "/moderation",
      consumedAt: null,
    });
    expect(rows[0]?.stateHash).not.toBe(started.state);
  });
});

describe("completeLogin", () => {
  it("creates a session for a staff member and revokes the access token", async () => {
    await authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
    const result = await login({ redirectPath: "/security" });

    expect(result.redirectPath).toBe("/security");
    expect(result.sessionToken.length).toBeGreaterThanOrEqual(32);
    expect(result.csrfToken.length).toBeGreaterThanOrEqual(32);
    expect(result.session.isOwner).toBe(false);
    expect(result.session.roles).toEqual(["SUPPORT"]);
    expect(result.session.permissions).toContain("dashboard.view");
    expect(oauth.revoked).toEqual(["access-token"]);

    const [row] = await db.select().from(dashboardSessions);
    expect(row).toMatchObject({
      tokenHash: hashToken(result.sessionToken),
      discordId: SUPPORT,
      csrfToken: result.csrfToken,
      ipAddress: "203.0.113.10",
    });
    expect(row?.tokenHash).not.toBe(result.sessionToken);
    expect(row?.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const [user] = await db.select().from(users).where(eq(users.discordId, SUPPORT));
    expect(user).toMatchObject({ username: "staff", globalName: "Staff Member" });
    expect(user?.lastLoginAt).toBeInstanceOf(Date);

    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.login"));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: SUPPORT, result: "success" });
  });

  it.each(["network", "http"] as const)("preserves login and logs safely when revocation fails (%s)", async (failure) => {
    await authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
    oauth.revokeFailure = failure;
    const warning = vi.spyOn(logger, "warn");
    const result = await login();
    expect(result.session.session.discordId).toBe(SUPPORT);
    expect(await auth.authenticate(result.sessionToken)).not.toBeNull();
    expect(warning).toHaveBeenCalledWith(expect.objectContaining({ stateId: expect.any(String) }), "Discord token revocation failed");
    expect(JSON.stringify(warning.mock.calls)).not.toContain("access-token");
    warning.mockRestore();
  });

  it("lets the owner in through the tenant membership, not the owner flag", async () => {
    oauth.userId = OWNER;
    const result = await login();
    expect(result.session.isOwner).toBe(true);
    // Inside a tenant the owner is bound by that tenant's role like everyone.
    expect(result.session.roles).toEqual(["ADMINISTRATOR"]);
    expect(result.session.permissions).toContain("tenant.manage");
    expect(result.session.permissions).not.toContain("platform.manage");
    expect(result.session.permissions).not.toContain("system.manage");
  });

  it("consumes the state exactly once", async () => {
    await authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
    const started = await auth.beginLogin();
    const state = new URL(started.authorizationUrl).searchParams.get("state") ?? "";
    await auth.completeLogin({ state, code: "auth-code" });
    await expect(auth.completeLogin({ state, code: "auth-code" })).rejects.toBeInstanceOf(UnauthorizedError);
    expect(await db.select().from(dashboardSessions)).toHaveLength(1);
  });

  it("rejects unknown, short and foreign-purpose states", async () => {
    await expect(
      auth.completeLogin({ state: "unknown-state-value-0000", code: "auth-code" }),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(auth.completeLogin({ state: "short", code: "auth-code" })).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    await expect(auth.completeLogin({ state: "unknown-state-value-0000", code: "" })).rejects.toBeInstanceOf(
      ValidationError,
    );

    const state = "verification-state-value-000000";
    await db.insert(oauthStates).values({
      stateHash: hashToken(state),
      purpose: "verification",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await expect(auth.completeLogin({ state, code: "auth-code" })).rejects.toBeInstanceOf(UnauthorizedError);
    const failures = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.login"));
    expect(failures).toHaveLength(2);
    expect(failures.every((row) => row.result === "failure")).toBe(true);
  });

  it("rejects an expired state", async () => {
    const state = "expired-state-value-000000000";
    await db.insert(oauthStates).values({
      stateHash: hashToken(state),
      purpose: "dashboard_login",
      expiresAt: new Date(Date.now() - 1_000),
    });
    await expect(auth.completeLogin({ state, code: "auth-code" })).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("signs in without guild membership but grants no dashboard permission", async () => {
    // Public install flow: any Discord account may sign in and add the bot.
    oauth.member = false;
    const result = await login();
    expect(result.session.isOwner).toBe(false);
    expect(result.session.permissions).not.toContain("dashboard.view");
    expect(await db.select().from(dashboardSessions)).toHaveLength(1);
  });

  it("gives a member without a staff role no dashboard permission", async () => {
    await authz.assignRole({ discordId: MEMBER, role: "MEMBER", assignedBy: OWNER });
    oauth.userId = MEMBER;
    const result = await login();
    expect(result.session.isOwner).toBe(false);
    expect(result.session.permissions).not.toContain("dashboard.view");
    expect(await db.select().from(dashboardSessions)).toHaveLength(1);
  });

  it("propagates an OAuth failure and audits it", async () => {
    oauth.tokenStatus = 400;
    await expect(login()).rejects.toBeInstanceOf(ExternalServiceError);
    const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.login"));
    expect(audit?.metadata).toMatchObject({ reason: "oauth_error" });
  });
});

describe("sessions", () => {
  beforeEach(async () => {
    await authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
  });

  it("authenticates a valid token and slides the expiry", async () => {
    const result = await login();
    await db.update(dashboardSessions).set({ expiresAt: new Date(Date.now() + 1_000) });
    const session = await auth.authenticate(result.sessionToken);
    expect(session?.session.discordId).toBe(SUPPORT);
    expect(session?.user.username).toBe("staff");
    expect(session?.permissions).toContain("dashboard.view");
    // A lookup renews the session for a full TTL.
    const renewed = (await db.select().from(dashboardSessions))[0]?.expiresAt.getTime() ?? 0;
    expect(renewed).toBeGreaterThan(Date.now() + SESSION_TTL_MS / 2);
  });

  it("returns null for missing, short, unknown and expired tokens", async () => {
    const result = await login();
    expect(await auth.authenticate(null)).toBeNull();
    expect(await auth.authenticate("")).toBeNull();
    expect(await auth.authenticate("short")).toBeNull();
    expect(await auth.authenticate("unknown-session-token-value")).toBeNull();
    await db.update(dashboardSessions).set({ expiresAt: new Date(Date.now() - 1_000) });
    expect(await auth.authenticate(result.sessionToken)).toBeNull();
    await expect(auth.requireSession(result.sessionToken)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it("invalidates the session on logout", async () => {
    const result = await login();
    expect(await auth.logout(result.sessionToken)).toBe(true);
    expect(await auth.authenticate(result.sessionToken)).toBeNull();
    expect(await auth.logout(result.sessionToken)).toBe(false);
    const [row] = await db.select().from(dashboardSessions);
    expect(row?.revokedReason).toBe("logout");
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.logout"));
    expect(audits).toHaveLength(1);
  });

  it("checks the CSRF token in constant time", async () => {
    const result = await login();
    const session = await auth.requireSession(result.sessionToken);
    expect(() => auth.verifyCsrf(session, result.csrfToken)).not.toThrow();
    expect(() => auth.verifyCsrf(session, `${result.csrfToken}x`)).toThrow(ForbiddenError);
    expect(() => auth.verifyCsrf(session, "wrong-token")).toThrow(ForbiddenError);
    expect(() => auth.verifyCsrf(session, null)).toThrow(ForbiddenError);
  });

  it("enforces permissions per session", async () => {
    const result = await login();
    const session = await auth.requireSession(result.sessionToken);
    expect(() => auth.requirePermission(session, "dashboard.view")).not.toThrow();
    expect(() => auth.requirePermission(session, "security.manage")).toThrow(ForbiddenError);

    // The `isOwner` flag unlocks /platform, never a tenant permission.
    const ownerSession = { ...session, isOwner: true };
    expect(() => auth.requirePermission(ownerSession, "security.manage")).toThrow(ForbiddenError);
  });

  it("revokes every session of an account", async () => {
    const first = await login();
    const second = await login();
    expect(await auth.listSessions(SUPPORT)).toHaveLength(2);
    expect(await auth.revokeAllSessions(SUPPORT, OWNER, "role_changed")).toBe(2);
    expect(await auth.authenticate(first.sessionToken)).toBeNull();
    expect(await auth.authenticate(second.sessionToken)).toBeNull();
    const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, "auth.sessions_revoked"));
    expect(audit?.metadata).toMatchObject({ reason: "role_changed", count: 2 });
  });

  it("drops sessions when ownership is transferred", async () => {
    const result = await login();
    expect(await auth.authenticate(result.sessionToken)).not.toBeNull();
    await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "console" });
    await db.update(dashboardSessions).set({ discordId: OWNER });
    await bootstrapOwner(
      db,
      { ownerDiscordId: "100000000000000002", discordGuildId: GUILD },
      { actor: "console" },
    );
    expect(await auth.authenticate(result.sessionToken)).toBeNull();
    const [row] = await db.select().from(dashboardSessions);
    expect(row?.revokedReason).toBe("ownership_change");
  });
});
