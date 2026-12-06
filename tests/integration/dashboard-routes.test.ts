import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { DashboardConfig } from "@guardian/config";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, VERIFY_COOKIE_NAME } from "@guardian/config";
import {
  auditLogs,
  createDatabase,
  memberVerification,
  moderationCases,
  ensureTenant,
  tenantFeatureEntitlements,
  type Database,
  users,
} from "@guardian/database";
import { DiscordOAuthClient } from "@guardian/discord";
import { bootstrapOwner } from "@guardian/permissions";
import { createLogger } from "@guardian/shared";
import { createServices, type Services } from "../../apps/dashboard/src/server/context.js";
import type { RouteDeps } from "../../apps/dashboard/src/server/http.js";
import {
  handleListAdministrators,
  handleBackupAction,
  handleListAudit,
  handleListMembers,
  handleListRoleHistory,
  handleRoleAction,
  handleListSessions,
  handleRevokeSessions,
  handleSystem,
} from "../../apps/dashboard/src/server/routes/admin.js";
import { handleActivity, handleAnalytics } from "../../apps/dashboard/src/server/routes/analytics.js";
import {
  handleCallback,
  handleDevLogin,
  handleLogin,
  handleLogout,
} from "../../apps/dashboard/src/server/routes/auth.js";
import {
  handleClosePoll,
  handleCreateGiveaway,
  handleCreatePoll,
  handleCreateShopItem,
  handleEconomy,
  handleEconomyAdjust,
  handleEngagement,
  handleGiveawayAction,
  handleListGiveaways,
  handleListTickets,
  handleGetTicket,
  handleTicketAction,
} from "../../apps/dashboard/src/server/routes/community.js";
import { handleHealth } from "../../apps/dashboard/src/server/routes/health.js";
import {
  handleCheckServer,
  handleCreateMaintenance,
  handleCreateServer,
  handleDeleteServer,
  handleGetServer,
  handleListIncidents,
  handleListServers,
  handleUpdateServer,
} from "../../apps/dashboard/src/server/routes/minecraft.js";
import {
  handleListHistory,
  handleListRoutes,
  handleResetRoute,
  handleRetryDelivery,
  handleSaveRoute,
  handleTestRoute,
} from "../../apps/dashboard/src/server/routes/notifications.js";
import {
  handleApplySetup,
  handleConfirmSetup,
  handleCreateChannel,
  handleCreateSetupDraft,
  handleGetSetupOperation,
  handleRenameChannel,
  handleSetChannelVisibility,
  handleSetupPlan,
} from "../../apps/dashboard/src/server/routes/setup.js";
import {
  handleDeleteCase,
  handleEditCase,
  handleGetCase,
  handleListAppeals,
  handleListCases,
  handleListRules,
  handleListWarnings,
  handleModerationAction,
  handleRemoveWarning,
  handleReviewAppeal,
  handleCreateRule,
  handleUpdateRule,
  handleDeleteRule,
  handleGetModerationConfig,
  handleUpdateModerationConfig,
} from "../../apps/dashboard/src/server/routes/moderation.js";
import {
  handleGetLockdown,
  handleGetSecurityConfig,
  handleListQuarantine,
  handleListRaids,
  handleListSecurityEvents,
  handleLockdown,
  handleReleaseQuarantine,
  handleReviewVerification,
  handleUpdateSecurityConfig,
} from "../../apps/dashboard/src/server/routes/security.js";
import {
  handleVerificationCaptcha,
  handleVerificationOpen,
  handleVerificationSession,
  handleVerificationStart,
} from "../../apps/dashboard/src/server/routes/verification.js";
import {
  handlePlatformPlans,
  handlePlatformTenant,
  handlePlatformTenants,
} from "../../apps/dashboard/src/server/routes/tenants.js";
import { handlePlatformTenantAction } from "../../apps/dashboard/src/server/routes/platform-actions.js";
import { handleTenantSelect } from "../../apps/dashboard/src/server/routes/tenant-select.js";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { runWithTenant, tenantMembers, upsertTenantMember } from "@guardian/database";
import { TEST_TENANT_ID, createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ADMIN = "200000000000000002";
const HEAD_MOD = "300000000000000003";
const MOD = "400000000000000004";
const SUPPORT = "500000000000000005";
const MEMBER = "600000000000000006";
const GUILD = "900000000000000001";
const APP_URL = "https://guardian.example.com";
const NEW_MEMBER_ROLE = "910000000000000001";
const VERIFIED_ROLE = "910000000000000002";
const STAFF_CHANNEL = "920000000000000001";
const PUBLIC_CHANNEL = "920000000000000002";
const QUARANTINE_ROLE = "910000000000000003";
const STAFF_ROLE = "910000000000000004";
const BOT_ID = "999999999999999999";

const logger = createLogger({ service: "dashboard-routes-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let services: Services;
let deps: RouteDeps;
let backupDir: string;
let oauthUser: { userId: string; member: boolean };
let ipCounter = 0;

/* ------------------------------- test helpers ------------------------------ */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeConfig(url: string): DashboardConfig {
  return {
    nodeEnv: "test",
    isProduction: false,
    isDevelopment: false,
    isTest: true,
    logLevel: "fatal",
    appUrl: APP_URL,
    appHostname: "guardian.example.com",
    databaseUrl: url,
    authDatabaseUrl: url,
    botDatabaseUrl: url,
    workerDatabaseUrl: url,
    migrationDatabaseUrl: url,
    tenantContextSigningKey: null,
    tenantContextKeyId: "current",
    discordGuildId: GUILD,
    ownerDiscordId: OWNER,
    discordClientId: "123456789012345678",
    discordClientSecret: "client-secret-value-for-tests",
    discordToken: "bot-token-that-is-long-enough-for-tests",
    backupEncryptionKey: Buffer.alloc(32, 9),
    backupDir,
    backupRetentionDays: 30,
    sessionSecret: "a-session-secret-that-is-long-enough-1",
    sessionTtlHours: 1,
    turnstileSiteKey: "0x4AAAAAAADnPIDROlWd_wc",
    turnstileSecretKey: "0x4AAAAAAABkMYinukE8nzY",
    authDevBypass: false,
    port: 3000,
    trustProxyHops: 1,
  };
}

interface RequestOptions {
  method?: string;
  cookie?: string;
  csrf?: string;
  origin?: string | null;
  body?: unknown;
  rawBody?: string;
  ip?: string;
}

/** Every request gets its own client address unless one is given. */
function req(path: string, options: RequestOptions = {}): Request {
  const headers = new Headers();
  if (options.cookie) headers.set("cookie", options.cookie);
  if (options.csrf !== undefined) headers.set("x-csrf-token", options.csrf);
  if (options.origin !== null) headers.set("origin", options.origin ?? APP_URL);
  ipCounter += 1;
  headers.set(
    "x-forwarded-for",
    options.ip ?? `198.51.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`,
  );
  headers.set("content-type", "application/json");
  const body = options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  return new Request(`${APP_URL}${path}`, { method: options.method ?? "GET", headers, body });
}

/** Cookie header value for one cookie of a response. */
function cookieValue(response: Response, name: string): string | null {
  for (const raw of response.headers.getSetCookie()) {
    const [pair] = raw.split(";");
    const separator = pair?.indexOf("=") ?? -1;
    if (pair && separator > 0 && pair.slice(0, separator) === name) {
      const value = pair.slice(separator + 1);
      return value === "" ? "" : decodeURIComponent(value);
    }
  }
  return null;
}

interface Jar {
  cookie: string;
  csrf: string;
  apply(response: Response): void;
}

function jarFrom(response: Response): Jar {
  const jar: Jar = {
    cookie: "",
    csrf: "",
    apply(next: Response): void {
      const session = cookieValue(next, SESSION_COOKIE_NAME);
      if (session !== null) jar.cookie = session === "" ? "" : `mg_session=${encodeURIComponent(session)}`;
      const csrf = cookieValue(next, CSRF_COOKIE_NAME);
      if (csrf !== null) jar.csrf = csrf;
    },
  };
  jar.apply(response);
  return jar;
}

/** Signs in through the real login and callback handlers. */
async function login(discordId: string): Promise<Jar> {
  oauthUser.userId = discordId;
  const start = await handleLogin(req("/api/auth/login?next=/moderation"), deps);
  if (start.status !== 302) throw new Error(`login failed with ${start.status}`);
  const location = start.headers.get("location");
  const state = location ? new URL(location).searchParams.get("state") : null;
  if (!state) throw new Error("login did not return a state");
  const callback = await handleCallback(
    req(`/api/auth/callback?code=code-${discordId}&state=${state}`),
    deps,
  );
  if (callback.status !== 303) throw new Error(`callback failed with ${callback.status}`);
  const jar = jarFrom(callback);
  if (!jar.cookie || !jar.csrf) throw new Error("callback did not set the session cookies");
  return jar;
}

function post(jar: Jar, path: string, body?: unknown): Request {
  return req(path, { method: "POST", cookie: jar.cookie, csrf: jar.csrf, body });
}

function get(jar: Jar, path: string): Request {
  return req(path, { cookie: jar.cookie });
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function countAudit(action: string): Promise<number> {
  const rows = await db.select().from(auditLogs).where(eq(auditLogs.action, action));
  return rows.length;
}

/* --------------------------------- fixtures -------------------------------- */

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  backupDir = await mkdtemp(join(tmpdir(), "guardian-dashboard-"));
});

afterAll(async () => {
  await testDb.stop();
  await rm(backupDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await testDb.reset();
  oauthUser = { userId: OWNER, member: true };
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 10,
    iconUrl: null,
  });
  discord.addChannel({ id: STAFF_CHANNEL, name: "staff-alerts", type: 0 });

  const oauth = new DiscordOAuthClient({
    clientId: "123456789012345678",
    clientSecret: "client-secret-value-for-tests",
    redirectUri: `${APP_URL}/api/auth/callback`,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/oauth2/token"))
        return jsonResponse({
          access_token: "access",
          expires_in: 604_800,
          scope: "identify",
          token_type: "Bearer",
        });
      if (url.endsWith("/oauth2/token/revoke")) return jsonResponse({});
      if (url.endsWith("/users/@me"))
        return jsonResponse({ id: oauthUser.userId, username: "user", global_name: "User", avatar: null });
      if (url.includes("/users/@me/guilds/")) {
        return oauthUser.member
          ? jsonResponse({ roles: ["1"], nick: null, joined_at: "2026-01-01T00:00:00.000Z", pending: false })
          : jsonResponse({}, 404);
      }
      return jsonResponse({}, 404);
    },
  });

  services = createServices({
    config: makeConfig(testDb.url),
    logger,
    database: testDb.handle,
    discord,
    oauth,
    botUserId: (await discord.getBotUser()).id,
    // The fake token carries the cdata the widget would have been given.
    turnstileFetch: async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { response: string };
      const cdata = body.response.startsWith("token:") ? body.response.slice("token:".length) : null;
      return jsonResponse({
        success: true,
        challenge_ts: new Date(Date.now() - 2_000).toISOString(),
        hostname: "guardian.example.com",
        action: "discord_verification",
        cdata,
        "error-codes": [],
      });
    },
  });
  deps = { services };

  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
  await services.authz.assignRole({ discordId: ADMIN, role: "ADMINISTRATOR", assignedBy: OWNER });
  await services.authz.assignRole({ discordId: HEAD_MOD, role: "HEAD_MODERATOR", assignedBy: OWNER });
  await services.authz.assignRole({ discordId: MOD, role: "MODERATOR", assignedBy: OWNER });
  await services.authz.assignRole({ discordId: SUPPORT, role: "SUPPORT", assignedBy: OWNER });
  await services.security.update(
    "verification",
    {
      newMemberRoleId: NEW_MEMBER_ROLE,
      verifiedRoleId: VERIFIED_ROLE,
      staffAlertChannelId: STAFF_CHANNEL,
      sessionTtlMinutes: 60,
      maxAttempts: 3,
    },
    OWNER,
  );
  await services.security.update("quarantine", { roleId: QUARANTINE_ROLE }, OWNER);
});

/* ---------------------------------- tests ---------------------------------- */

describe("health route", () => {
  it("reports readiness without a session", async () => {
    const response = await handleHealth(deps);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect(body.status).toBe("ok");
    expect((body.checks as { database: { status: string } }).database.status).toBe("ok");
  });

  it("reports 503 when the database is unreachable", async () => {
    const unreachable = createDatabase({
      connectionString: "postgres://guardian:guardian@127.0.0.1:1/guardian",
      max: 1,
    });
    try {
      const response = await handleHealth({ services: { ...services, database: unreachable } });
      expect(response.status).toBe(503);
      expect((await bodyOf(response)).status).toBe("fail");
    } finally {
      await unreachable.close();
    }
  });
});

describe("authentication", () => {
  it("redirects the login to Discord with a state", async () => {
    const response = await handleLogin(req("/api/auth/login?next=/security"), deps);
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.origin).toBe("https://discord.com");
    expect(location.searchParams.get("redirect_uri")).toBe(`${APP_URL}/api/auth/callback`);
    expect(location.searchParams.get("state")).toHaveLength(43);
  });

  it("looks up the OAuth callback state through the restricted identity database", async () => {
    const start = await handleLogin(req("/api/auth/login"), deps);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const appDbWithoutIdentityReads = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "select") {
          return () => {
            throw new Error("OAuth state lookup used the tenant-data database");
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const callbackDeps: RouteDeps = {
      services: {
        ...services,
        database: { ...services.database, db: appDbWithoutIdentityReads },
      },
    };

    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`), callbackDeps);
    expect(callback.status).toBe(303);
  });

  it("ignores a redirect target outside the application", async () => {
    const start = await handleLogin(req("/api/auth/login?next=https://evil.example/steal"), deps);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`), deps);
    expect(callback.headers.get("location")).toBe("/");
  });

  it("sets an HttpOnly session cookie and a readable CSRF cookie", async () => {
    const jar = await login(HEAD_MOD);
    const start = await handleLogin(req("/api/auth/login"), deps);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    oauthUser.userId = HEAD_MOD;
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`), deps);
    const sessionCookie = callback.headers
      .getSetCookie()
      .find((raw) => raw.startsWith(`${SESSION_COOKIE_NAME}=`));
    const csrfCookie = callback.headers.getSetCookie().find((raw) => raw.startsWith(`${CSRF_COOKIE_NAME}=`));
    expect(sessionCookie).toContain("HttpOnly");
    expect(sessionCookie).toContain("SameSite=Lax");
    expect(csrfCookie).not.toContain("HttpOnly");
    expect(jar.csrf).toHaveLength(43);
  });

  it("lets any Discord account sign in but grants no dashboard access", async () => {
    // The public flow needs a session before Guardian is installed anywhere,
    // so login succeeds; tenant-scoped routes still require a role.
    oauthUser = { userId: ADMIN, member: false };
    const start = await handleLogin(req("/api/auth/login"), deps);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`), deps);
    expect(callback.headers.get("location")).toBe("/");
    const sessionCookie = callback.headers
      .getSetCookie()
      .find((raw) => raw.startsWith(`${SESSION_COOKIE_NAME}=`));
    expect(sessionCookie).toBeDefined();
  });

  it("refuses a member without a staff role", async () => {
    const jar = await login(MEMBER);
    const response = await handleListCases(get(jar, "/api/moderation/cases"), deps);
    expect(response.status).toBe(403);
  });

  it("refuses a callback whose state was never issued", async () => {
    const callback = await handleCallback(
      req("/api/auth/callback?code=c&state=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      deps,
    );
    expect(callback.headers.get("location")).toBe("/login?error=invalid_state");
  });

  it("rejects a request without a session", async () => {
    const response = await handleListCases(req("/api/moderation/cases"), deps);
    expect(response.status).toBe(401);
    await expect(bodyOf(response)).resolves.toEqual({
      error: { code: "UNAUTHORIZED", message: "Authentication required" },
    });
  });

  it("rejects a forged session cookie", async () => {
    const response = await handleListCases(
      req("/api/moderation/cases", { cookie: "mg_session=not-a-real-session-token-value" }),
      deps,
    );
    expect(response.status).toBe(401);
  });

  it("revokes the session on logout", async () => {
    const jar = await login(MOD);
    const logout = await handleLogout(post(jar, "/api/auth/logout"), deps);
    expect(logout.status).toBe(200);
    expect(cookieValue(logout, SESSION_COOKIE_NAME)).toBe("");
    expect(await handleListCases(get(jar, "/api/moderation/cases"), deps)).toMatchObject({ status: 401 });
  });

  it("rate-limits repeated login attempts from one address", async () => {
    const ip = "203.0.113.77";
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await handleLogin(req("/api/auth/login", { ip }), deps)).status).toBe(302);
    }
    expect((await handleLogin(req("/api/auth/login", { ip }), deps)).status).toBe(429);
  });

  it("keeps the development sign-in disabled unless the bypass is configured", async () => {
    const denied = await handleDevLogin(
      req("/api/auth/dev-login", { method: "POST", body: { discordId: OWNER } }),
      deps,
    );
    expect(denied.status).toBe(403);

    services.config.authDevBypass = true;
    const allowed = await handleDevLogin(
      req("/api/auth/dev-login", { method: "POST", body: { discordId: HEAD_MOD } }),
      deps,
    );
    expect(allowed.status).toBe(200);
    expect(cookieValue(allowed, SESSION_COOKIE_NAME)).toHaveLength(43);
    services.config.authDevBypass = false;
  });
});

describe("request guards", () => {
  it("requires the CSRF token on a mutation", async () => {
    const jar = await login(MOD);
    const without = await handleModerationAction(
      req("/api/moderation/actions", {
        method: "POST",
        cookie: jar.cookie,
        body: { action: "warn", targetId: MEMBER, reason: "Spamming links" },
      }),
      deps,
    );
    expect(without.status).toBe(403);

    const wrong = await handleModerationAction(
      req("/api/moderation/actions", {
        method: "POST",
        cookie: jar.cookie,
        csrf: "x".repeat(43),
        body: { action: "warn", targetId: MEMBER, reason: "Spamming links" },
      }),
      deps,
    );
    expect(wrong.status).toBe(403);
  });

  it("requires a same-origin Origin header on a mutation", async () => {
    const jar = await login(MOD);
    const body = { action: "warn", targetId: MEMBER, reason: "Spamming links" };
    expect(
      (
        await handleModerationAction(
          req("/api/moderation/actions", {
            method: "POST",
            cookie: jar.cookie,
            csrf: jar.csrf,
            origin: null,
            body,
          }),
          deps,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleModerationAction(
          req("/api/moderation/actions", {
            method: "POST",
            cookie: jar.cookie,
            csrf: jar.csrf,
            origin: "https://evil.example",
            body,
          }),
          deps,
        )
      ).status,
    ).toBe(403);
  });

  it("rejects a malformed JSON body with a validation error", async () => {
    const jar = await login(MOD);
    const response = await handleModerationAction(
      req("/api/moderation/actions", {
        method: "POST",
        cookie: jar.cookie,
        csrf: jar.csrf,
        rawBody: "{oops",
      }),
      deps,
    );
    expect(response.status).toBe(400);
    await expect(bodyOf(response)).resolves.toMatchObject({ error: { code: "VALIDATION" } });
  });

  it("stops serving a session whose roles were revoked", async () => {
    const jar = await login(MOD);
    expect((await handleListCases(get(jar, "/api/moderation/cases"), deps)).status).toBe(200);
    await services.authz.revokeRole({ discordId: MOD, role: "MODERATOR", revokedBy: OWNER });
    const response = await handleListCases(get(jar, "/api/moderation/cases"), deps);
    expect(response.status).toBe(403);
    await expect(bodyOf(response)).resolves.toMatchObject({ error: { code: "FORBIDDEN" } });
  });
});

describe("moderation routes", () => {
  it("lets a moderator warn and time out", async () => {
    const jar = await login(MOD);
    const warn = await handleModerationAction(
      post(jar, "/api/moderation/actions", {
        action: "warn",
        targetId: MEMBER,
        reason: "Spamming links",
        severity: "moderate",
      }),
      deps,
    );
    expect(warn.status).toBe(200);
    const warned = await bodyOf(warn);
    expect(warned.activePoints).toBe(2);

    const timeout = await handleModerationAction(
      post(jar, "/api/moderation/actions", {
        action: "timeout",
        targetId: MEMBER,
        reason: "Cooling off",
        durationSeconds: 600,
      }),
      deps,
    );
    expect(timeout.status).toBe(200);
    expect(discord.timeouts.has(MEMBER)).toBe(true);

    const cases = await db.select().from(moderationCases);
    expect(cases.map((row) => row.action).sort()).toEqual(["timeout", "warn"]);
  });

  it("requires a duration for a timeout", async () => {
    const jar = await login(MOD);
    const response = await handleModerationAction(
      post(jar, "/api/moderation/actions", { action: "timeout", targetId: MEMBER, reason: "Cooling off" }),
      deps,
    );
    expect(response.status).toBe(400);
  });

  it("refuses a ban from a moderator and allows it for a head moderator", async () => {
    const mod = await login(MOD);
    const denied = await handleModerationAction(
      post(mod, "/api/moderation/actions", { action: "ban", targetId: MEMBER, reason: "Repeated abuse" }),
      deps,
    );
    expect(denied.status).toBe(403);
    expect(discord.bans.has(MEMBER)).toBe(false);

    const head = await login(HEAD_MOD);
    const allowed = await handleModerationAction(
      post(head, "/api/moderation/actions", { action: "ban", targetId: MEMBER, reason: "Repeated abuse" }),
      deps,
    );
    expect(allowed.status).toBe(200);
    expect(discord.bans.has(MEMBER)).toBe(true);
  });

  it("lists, reads, edits and deletes a case", async () => {
    const mod = await login(MOD);
    const created = await bodyOf(
      await handleModerationAction(
        post(mod, "/api/moderation/actions", { action: "warn", targetId: MEMBER, reason: "First warning" }),
        deps,
      ),
    );
    const caseId = (created.case as { id: string }).id;

    const list = await handleListCases(get(mod, "/api/moderation/cases?page=1&pageSize=10"), deps);
    expect((await bodyOf(list)).total).toBe(1);

    const single = await handleGetCase(get(mod, `/api/moderation/cases/${caseId}`), deps, caseId);
    expect(single.status).toBe(200);

    const invalid = await handleGetCase(get(mod, "/api/moderation/cases/not-a-uuid"), deps, "not-a-uuid");
    expect(invalid.status).toBe(400);

    const edited = await handleEditCase(
      req(`/api/moderation/cases/${caseId}`, {
        method: "PATCH",
        cookie: mod.cookie,
        csrf: mod.csrf,
        body: { reason: "First warning, clarified" },
      }),
      deps,
      caseId,
    );
    expect(edited.status).toBe(200);

    const support = await login(SUPPORT);
    expect(
      (
        await handleEditCase(
          req(`/api/moderation/cases/${caseId}`, {
            method: "PATCH",
            cookie: support.cookie,
            csrf: support.csrf,
            body: { reason: "Not allowed" },
          }),
          deps,
          caseId,
        )
      ).status,
    ).toBe(403);

    const deleted = await handleDeleteCase(
      req(`/api/moderation/cases/${caseId}`, {
        method: "DELETE",
        cookie: mod.cookie,
        csrf: mod.csrf,
        body: { reason: "Duplicate" },
      }),
      deps,
      caseId,
    );
    expect(deleted.status).toBe(200);
    expect((await handleGetCase(get(mod, `/api/moderation/cases/${caseId}`), deps, caseId)).status).toBe(404);
  });

  it("lists and removes warnings", async () => {
    const mod = await login(MOD);
    const created = await bodyOf(
      await handleModerationAction(
        post(mod, "/api/moderation/actions", { action: "warn", targetId: MEMBER, reason: "First warning" }),
        deps,
      ),
    );
    const warningId = (created.warning as { id: string }).id;

    const listed = await handleListWarnings(get(mod, `/api/moderation/warnings?target=${MEMBER}`), deps);
    expect(((await bodyOf(listed)).items as unknown[]).length).toBe(1);

    expect((await handleListWarnings(get(mod, "/api/moderation/warnings"), deps)).status).toBe(400);

    const removed = await handleRemoveWarning(
      post(mod, "/api/moderation/warnings", { warningId, reason: "Issued by mistake" }),
      deps,
    );
    expect(removed.status).toBe(200);
    expect(
      (
        (await bodyOf(await handleListWarnings(get(mod, `/api/moderation/warnings?target=${MEMBER}`), deps)))
          .items as unknown[]
      ).length,
    ).toBe(0);
  });

  it("reviews an appeal", async () => {
    const mod = await login(MOD);
    const created = await bodyOf(
      await handleModerationAction(
        post(mod, "/api/moderation/actions", {
          action: "timeout",
          targetId: MEMBER,
          reason: "Cooling off",
          durationSeconds: 600,
        }),
        deps,
      ),
    );
    const caseId = (created.case as { id: string }).id;
    const { appealId } = await services.moderation.submitAppeal({
      caseId,
      submittedBy: MEMBER,
      reason: "It was a misunderstanding",
    });

    const pending = await handleListAppeals(get(mod, "/api/moderation/appeals?status=pending"), deps);
    expect(((await bodyOf(pending)).items as unknown[]).length).toBe(1);

    const reviewed = await handleReviewAppeal(
      post(mod, `/api/moderation/appeals/${appealId}`, { decision: "denied", notes: "The evidence stands" }),
      deps,
      appealId,
    );
    expect(reviewed.status).toBe(200);
    expect(((await bodyOf(reviewed)).case as { appealStatus: string }).appealStatus).toBe("denied");
  });

  it("manages automod rules and the moderation configuration", async () => {
    const head = await login(HEAD_MOD);
    const created = await handleCreateRule(
      post(head, "/api/moderation/rules", { name: "Link filter", type: "suspicious_link", action: "delete" }),
      deps,
    );
    expect(created.status).toBe(201);
    const ruleId = ((await bodyOf(created)).rule as { id: string }).id;

    const support = await login(SUPPORT);
    expect(
      (
        await handleCreateRule(
          post(support, "/api/moderation/rules", { name: "Nope", type: "caps", action: "delete" }),
          deps,
        )
      ).status,
    ).toBe(403);
    expect((await handleListRules(get(support, "/api/moderation/rules"), deps)).status).toBe(200);

    const updated = await handleUpdateRule(
      req(`/api/moderation/rules/${ruleId}`, {
        method: "PATCH",
        cookie: head.cookie,
        csrf: head.csrf,
        body: { enabled: false },
      }),
      deps,
      ruleId,
    );
    expect(((await bodyOf(updated)).rule as { enabled: boolean }).enabled).toBe(false);

    expect(
      (
        await handleDeleteRule(
          req(`/api/moderation/rules/${ruleId}`, { method: "DELETE", cookie: head.cookie, csrf: head.csrf }),
          deps,
          ruleId,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handleDeleteRule(
          req(`/api/moderation/rules/${ruleId}`, { method: "DELETE", cookie: head.cookie, csrf: head.csrf }),
          deps,
          ruleId,
        )
      ).status,
    ).toBe(404);

    const config = await handleGetModerationConfig(get(head, "/api/moderation/config"), deps);
    expect(config.status).toBe(200);
    const saved = await handleUpdateModerationConfig(
      req("/api/moderation/config", {
        method: "PUT",
        cookie: head.cookie,
        csrf: head.csrf,
        body: { value: { warningExpiryDays: 30 } },
      }),
      deps,
    );
    expect(saved.status).toBe(200);
    expect(((await bodyOf(saved)).config as { warningExpiryDays: number }).warningExpiryDays).toBe(30);
  });
});

describe("security routes", () => {
  it("checks the permission of each setting", async () => {
    const head = await login(HEAD_MOD);
    const raid = await handleUpdateSecurityConfig(
      req("/api/security/config", {
        method: "PUT",
        cookie: head.cookie,
        csrf: head.csrf,
        body: { name: "raid", value: { joinWarningCount: 8 } },
      }),
      deps,
    );
    expect(raid.status).toBe(200);
    const raidSettings = (await bodyOf(raid)).settings as {
      raid: { joinWarningCount: number; joinWarningWindowSeconds: number };
    };
    expect(raidSettings.raid.joinWarningCount).toBe(8);
    // Keys that were not sent keep their value.
    expect(raidSettings.raid.joinWarningWindowSeconds).toBe(10);

    const verification = await handleUpdateSecurityConfig(
      req("/api/security/config", {
        method: "PUT",
        cookie: head.cookie,
        csrf: head.csrf,
        body: { name: "verification", value: { maxAttempts: 4 } },
      }),
      deps,
    );
    expect(verification.status).toBe(403);

    const admin = await login(ADMIN);
    const allowed = await handleUpdateSecurityConfig(
      req("/api/security/config", {
        method: "PUT",
        cookie: admin.cookie,
        csrf: admin.csrf,
        body: { name: "verification", value: { maxAttempts: 4 } },
      }),
      deps,
    );
    expect(allowed.status).toBe(200);

    const unknown = await handleUpdateSecurityConfig(
      req("/api/security/config", {
        method: "PUT",
        cookie: admin.cookie,
        csrf: admin.csrf,
        body: { name: "nope", value: {} },
      }),
      deps,
    );
    expect(unknown.status).toBe(400);
    const invalid = await handleUpdateSecurityConfig(
      req("/api/security/config", {
        method: "PUT",
        cookie: admin.cookie,
        csrf: admin.csrf,
        body: { name: "verification", value: { maxAttempts: "many" } },
      }),
      deps,
    );
    expect(invalid.status).toBe(400);
  });

  it("reads the whole configuration", async () => {
    const jar = await login(MOD);
    const response = await handleGetSecurityConfig(get(jar, "/api/security/config"), deps);
    const settings = (await bodyOf(response)).settings as Record<string, unknown>;
    expect(Object.keys(settings).sort()).toEqual([
      "lockdown",
      "quarantine",
      "raid",
      "retention",
      "risk",
      "spam",
      "verification",
    ]);
  });

  it("keeps lockdown with the owner even for a head moderator", async () => {
    const head = await login(HEAD_MOD);
    expect(
      (
        await handleLockdown(
          post(head, "/api/security/lockdown", { action: "activate", reason: "Raid in progress" }),
          deps,
        )
      ).status,
    ).toBe(403);

    const owner = await login(OWNER);
    const activated = await handleLockdown(
      post(owner, "/api/security/lockdown", { action: "activate", reason: "Raid in progress" }),
      deps,
    );
    expect(activated.status).toBe(200);
    expect(((await bodyOf(activated)).lockdown as { status: string }).status).toBe("active");
    expect(await countAudit("security.lockdown.activated")).toBe(1);

    const active = await handleGetLockdown(get(head, "/api/security/lockdown"), deps);
    expect(((await bodyOf(active)).lockdown as { status: string }).status).toBe("active");

    const released = await handleLockdown(
      post(owner, "/api/security/lockdown", { action: "release", reason: "Raid over" }),
      deps,
    );
    expect(released.status).toBe(200);
    expect(((await bodyOf(released)).lockdown as { status: string }).status).toBe("released");
  });

  it("lists raids, events and quarantine with the right permissions", async () => {
    const mod = await login(MOD);
    expect((await handleListRaids(get(mod, "/api/security/raids"), deps)).status).toBe(200);
    expect(
      (await handleListSecurityEvents(get(mod, "/api/security/events?severity=high"), deps)).status,
    ).toBe(200);
    expect((await handleListQuarantine(get(mod, "/api/security/quarantine"), deps)).status).toBe(403);

    const head = await login(HEAD_MOD);
    expect((await handleListQuarantine(get(head, "/api/security/quarantine"), deps)).status).toBe(200);
  });

  it("releases a quarantined member and reviews a held member", async () => {
    const joined = await services.verification.handleMemberJoin({
      discordId: MEMBER,
      username: "newbie",
      globalName: "Newbie",
      avatarUrl: null,
      hasCustomAvatar: false,
      accountCreatedAt: new Date(Date.now() - 2 * 3_600_000),
      joinedAt: new Date(),
    });
    expect(joined.outcome).toBe("staff_review");

    // Reviewing a held member needs verification.manage, which only administrators hold.
    const head = await login(HEAD_MOD);
    expect(
      (
        await handleReviewVerification(
          post(head, "/api/security/verification", {
            discordId: MEMBER,
            decision: "approve",
            reason: "Looks fine",
          }),
          deps,
        )
      ).status,
    ).toBe(403);

    const admin = await login(ADMIN);
    const reviewed = await handleReviewVerification(
      post(admin, "/api/security/verification", {
        discordId: MEMBER,
        decision: "quarantine",
        reason: "Suspicious account",
      }),
      deps,
    );
    expect(reviewed.status).toBe(200);
    expect(((await bodyOf(reviewed)).verification as { status: string }).status).toBe("quarantined");

    const listed = await handleListQuarantine(get(head, "/api/security/quarantine"), deps);
    expect(((await bodyOf(listed)).items as unknown[]).length).toBe(1);

    const released = await handleReleaseQuarantine(
      post(head, "/api/security/quarantine", { discordId: MEMBER, reason: "Cleared by staff" }),
      deps,
    );
    expect(released.status).toBe(200);
    expect(
      (
        await handleReleaseQuarantine(
          post(head, "/api/security/quarantine", { discordId: MEMBER, reason: "Again" }),
          deps,
        )
      ).status,
    ).toBe(404);

    const row = await db.query.memberVerification.findFirst({
      where: eq(memberVerification.discordId, MEMBER),
    });
    expect(row?.status).toBe("released");
  });
});

describe("member verification flow", () => {
  const TWO_YEARS_MS = 730 * 24 * 3_600_000;

  async function join(): Promise<string> {
    const outcome = await services.verification.handleMemberJoin({
      discordId: MEMBER,
      username: "steve",
      globalName: "Steve",
      avatarUrl: "https://cdn.discordapp.com/avatars/1/a.png",
      hasCustomAvatar: true,
      accountCreatedAt: new Date(Date.now() - TWO_YEARS_MS),
      joinedAt: new Date(),
    });
    if (outcome.outcome !== "verification_required") throw new Error(`unexpected outcome ${outcome.outcome}`);
    return outcome.verificationUrl.split("/verify/")[1] ?? "";
  }

  it("exchanges the link for a cookie and completes both steps", async () => {
    const token = await join();
    expect((await handleVerificationSession(req("/api/verify/session"), deps)).status).toBe(200);
    await expect(bodyOf(await handleVerificationSession(req("/api/verify/session"), deps))).resolves.toEqual({
      state: "missing",
    });

    const open = await handleVerificationOpen(req(`/api/verify/open?token=${token}`), deps);
    expect(open.status).toBe(303);
    expect(open.headers.get("location")).toBe("/verify");
    expect(open.headers.get("referrer-policy")).toBe("no-referrer");
    const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(cookieValue(open, VERIFY_COOKIE_NAME) ?? "")}`;

    await expect(
      bodyOf(await handleVerificationSession(req("/api/verify/session", { cookie }), deps)),
    ).resolves.toMatchObject({ state: "identity" });
    expect(
      (
        await handleVerificationCaptcha(
          req("/api/verify/captcha", { method: "POST", cookie, body: { turnstileToken: "token:x" } }),
          deps,
        )
      ).status,
    ).toBe(400);

    const start = await handleVerificationStart(req("/api/verify/start", { method: "POST", cookie }), deps);
    expect(start.status).toBe(200);
    const state =
      new URL(((await bodyOf(start)).authorizationUrl as string) ?? "").searchParams.get("state") ?? "";

    oauthUser.userId = MEMBER;
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`, { cookie }), deps);
    expect(callback.headers.get("location")).toBe("/verify?step=captcha");

    const captchaStep = await bodyOf(
      await handleVerificationSession(req("/api/verify/session", { cookie }), deps),
    );
    expect(captchaStep.state).toBe("captcha");
    const cdata = captchaStep.cdata as string;
    expect(cdata).toMatch(/^[0-9a-f-]{36}$/);

    const done = await handleVerificationCaptcha(
      req("/api/verify/captcha", { method: "POST", cookie, body: { turnstileToken: `token:${cdata}` } }),
      deps,
    );
    expect(done.status).toBe(200);
    await expect(bodyOf(done)).resolves.toMatchObject({ ok: true, status: "verified" });
    expect(cookieValue(done, VERIFY_COOKIE_NAME)).toBe("");

    const row = await db.query.memberVerification.findFirst({
      where: eq(memberVerification.discordId, MEMBER),
    });
    expect(row?.status).toBe("verified");
  });

  it("refuses a CAPTCHA submitted without the link cookie", async () => {
    await join();
    const response = await handleVerificationCaptcha(
      req("/api/verify/captcha", { method: "POST", body: { turnstileToken: "token:x" } }),
      deps,
    );
    expect(response.status).toBe(401);
  });

  it("refuses a cross-origin start request", async () => {
    const token = await join();
    const open = await handleVerificationOpen(req(`/api/verify/open?token=${token}`), deps);
    const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(cookieValue(open, VERIFY_COOKIE_NAME) ?? "")}`;
    const response = await handleVerificationStart(
      req("/api/verify/start", { method: "POST", cookie, origin: "https://evil.example" }),
      deps,
    );
    expect(response.status).toBe(403);
  });

  it("rejects an unknown link and an identity mismatch", async () => {
    const unknown = await handleVerificationOpen(
      req("/api/verify/open?token=unknown-token-that-is-long-enough"),
      deps,
    );
    expect(unknown.headers.get("location")).toBe("/verify?error=invalid_link");

    const token = await join();
    const open = await handleVerificationOpen(req(`/api/verify/open?token=${token}`), deps);
    const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(cookieValue(open, VERIFY_COOKIE_NAME) ?? "")}`;
    const start = await handleVerificationStart(req("/api/verify/start", { method: "POST", cookie }), deps);
    const state =
      new URL(((await bodyOf(start)).authorizationUrl as string) ?? "").searchParams.get("state") ?? "";

    oauthUser.userId = MOD;
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`, { cookie }), deps);
    expect(callback.headers.get("location")).toBe("/verify?error=identity_mismatch");
  });

  it("does not let a verification state sign in to the dashboard", async () => {
    const token = await join();
    const open = await handleVerificationOpen(req(`/api/verify/open?token=${token}`), deps);
    const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(cookieValue(open, VERIFY_COOKIE_NAME) ?? "")}`;
    const start = await handleVerificationStart(req("/api/verify/start", { method: "POST", cookie }), deps);
    const state =
      new URL(((await bodyOf(start)).authorizationUrl as string) ?? "").searchParams.get("state") ?? "";

    oauthUser.userId = MEMBER;
    const callback = await handleCallback(req(`/api/auth/callback?code=c&state=${state}`, { cookie }), deps);
    expect(callback.headers.get("location")).toBe("/verify?step=captcha");
    expect(cookieValue(callback, SESSION_COOKIE_NAME)).toBeNull();
  });
});

describe("minecraft routes", () => {
  async function createServer(jar: Jar): Promise<string> {
    const response = await handleCreateServer(
      post(jar, "/api/minecraft/servers", {
        name: "Survival",
        edition: "java",
        address: "127.0.0.1",
        port: 25565,
      }),
      deps,
    );
    expect(response.status).toBe(201);
    return ((await bodyOf(response)).server as { id: string }).id;
  }

  it("lets only the owner create, update, check and delete a server", async () => {
    const admin = await login(ADMIN);
    // Even an administrator cannot change what is monitored.
    expect(
      (
        await handleCreateServer(
          post(admin, "/api/minecraft/servers", { name: "Nope", edition: "java", address: "127.0.0.1" }),
          deps,
        )
      ).status,
    ).toBe(403);

    const owner = await login(OWNER);
    const serverId = await createServer(owner);
    const mod = await login(MOD);
    expect(
      (await handleCheckServer(post(mod, `/api/minecraft/servers/${serverId}/check`), deps, serverId)).status,
    ).toBe(403);

    const listed = await bodyOf(await handleListServers(get(mod, "/api/minecraft/servers"), deps));
    expect(listed.total).toBe(1);

    const detail = await handleGetServer(get(mod, `/api/minecraft/servers/${serverId}`), deps, serverId);
    expect(detail.status).toBe(200);

    const updated = await handleUpdateServer(
      req(`/api/minecraft/servers/${serverId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        csrf: owner.csrf,
        body: { name: "Survival 2" },
      }),
      deps,
      serverId,
    );
    expect(((await bodyOf(updated)).server as { name: string }).name).toBe("Survival 2");

    // A mutation without the CSRF token is refused before anything runs.
    expect(
      (
        await handleUpdateServer(
          req(`/api/minecraft/servers/${serverId}`, {
            method: "PATCH",
            cookie: owner.cookie,
            body: { name: "Survival 3" },
          }),
          deps,
          serverId,
        )
      ).status,
    ).toBe(403);

    // A channel of another server is never accepted as a destination.
    const foreign = await handleUpdateServer(
      req(`/api/minecraft/servers/${serverId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        csrf: owner.csrf,
        body: { offlineChannelId: "123456789012345678" },
      }),
      deps,
      serverId,
    );
    expect(foreign.status).toBe(400);

    // Nothing listens on the port, so the check fails fast and records it.
    const checked = await handleCheckServer(
      post(owner, `/api/minecraft/servers/${serverId}/check`),
      deps,
      serverId,
    );
    expect(checked.status).toBe(200);
    expect(((await bodyOf(checked)).outcome as { check: { online: boolean } }).check.online).toBe(false);

    const window = await handleCreateMaintenance(
      post(owner, `/api/minecraft/servers/${serverId}/maintenance`, {
        title: "Upgrade",
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        endsAt: new Date(Date.now() + 7_200_000).toISOString(),
      }),
      deps,
      serverId,
    );
    expect(window.status).toBe(201);

    const badWindow = await handleCreateMaintenance(
      post(owner, `/api/minecraft/servers/${serverId}/maintenance`, {
        title: "Upgrade",
        startsAt: new Date(Date.now() + 7_200_000).toISOString(),
        endsAt: new Date(Date.now() + 3_600_000).toISOString(),
      }),
      deps,
      serverId,
    );
    expect(badWindow.status).toBe(400);

    expect(
      (await handleListIncidents(get(mod, `/api/minecraft/incidents?serverId=${serverId}`), deps)).status,
    ).toBe(200);
    expect(
      (
        await handleDeleteServer(
          req(`/api/minecraft/servers/${serverId}`, {
            method: "DELETE",
            cookie: admin.cookie,
            csrf: admin.csrf,
          }),
          deps,
          serverId,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleDeleteServer(
          req(`/api/minecraft/servers/${serverId}`, {
            method: "DELETE",
            cookie: owner.cookie,
            csrf: owner.csrf,
          }),
          deps,
          serverId,
        )
      ).status,
    ).toBe(200);
    expect(
      (await handleGetServer(get(mod, `/api/minecraft/servers/${serverId}`), deps, serverId)).status,
    ).toBe(404);
  });
});

/**
 * A guild the channel directory can reason about: an @everyone role that
 * grants the bot its permissions, a public channel and a staff-only channel.
 */
function seedChannelGuild(): void {
  const permissions = [
    "ViewChannel",
    "SendMessages",
    "EmbedLinks",
    "ReadMessageHistory",
    "AttachFiles",
    "ManageChannels",
    "ManageRoles",
  ];
  discord.roles.set(GUILD, {
    id: GUILD,
    name: "@everyone",
    position: 0,
    managed: false,
    mentionable: false,
    hoist: false,
    color: 0,
    permissions,
  });
  discord.roles.set(STAFF_ROLE, {
    id: STAFF_ROLE,
    name: "Staff",
    position: 1,
    managed: false,
    mentionable: false,
    hoist: false,
    color: 0,
    permissions: ["ViewChannel"],
  });
  discord.addMember({
    user: {
      id: BOT_ID,
      username: "Guardian",
      globalName: null,
      discriminator: null,
      avatarUrl: null,
      bot: true,
    },
    nick: null,
    roleIds: [],
    joinedAt: null,
    communicationDisabledUntil: null,
    pending: false,
  });
  discord.addChannel({ id: PUBLIC_CHANNEL, name: "general", type: 0 });
  const staff = discord.channels.get(STAFF_CHANNEL);
  if (staff) {
    staff.overwrites = [
      { id: GUILD, type: "role", allow: [], deny: ["ViewChannel"] },
      { id: STAFF_ROLE, type: "role", allow: ["ViewChannel", "ReadMessageHistory"], deny: [] },
      {
        id: BOT_ID,
        type: "member",
        allow: ["ViewChannel", "SendMessages", "EmbedLinks", "ReadMessageHistory"],
        deny: [],
      },
    ];
  }
}

describe("notification routes", () => {
  beforeEach(() => {
    seedChannelGuild();
  });

  it("lists every category with the channels the bot can post in", async () => {
    const admin = await login(ADMIN);
    const response = await handleListRoutes(get(admin, "/api/notifications/routes"), deps);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    const routes = body.routes as { category: string; configured: boolean }[];
    expect(routes.length).toBeGreaterThan(40);
    expect(routes.every((route) => route.configured === false)).toBe(true);
    const channels = body.channels as { id: string; visibility: string; permissionsOk: boolean }[];
    expect(channels.map((channel) => channel.id).sort()).toEqual([PUBLIC_CHANNEL, STAFF_CHANNEL].sort());
    expect(channels.find((channel) => channel.id === STAFF_CHANNEL)?.visibility).toBe("restricted");
    expect(channels.find((channel) => channel.id === PUBLIC_CHANNEL)?.visibility).toBe("public");

    // A moderator has no channel permission.
    const mod = await login(MOD);
    expect((await handleListRoutes(get(mod, "/api/notifications/routes"), deps)).status).toBe(403);
  });

  it("saves, tests and resets a route, and refuses unsafe destinations", async () => {
    const admin = await login(ADMIN);
    const save = (category: string, body: unknown, jar = admin): Promise<Response> =>
      handleSaveRoute(
        req(`/api/notifications/routes/${category}`, {
          method: "PUT",
          cookie: jar.cookie,
          csrf: jar.csrf,
          body,
        }),
        deps,
        category,
      );

    // Staff-only content may not be routed to a channel every member reads.
    expect((await save("security.raid_alert", { channelId: PUBLIC_CHANNEL, enabled: true })).status).toBe(
      400,
    );
    // A channel of another server, or one that does not exist, is refused.
    expect(
      (await save("community.level_up", { channelId: "123456789012345678", enabled: true })).status,
    ).toBe(400);
    expect((await save("community.nope", { channelId: PUBLIC_CHANNEL, enabled: true })).status).toBe(400);
    // Without the CSRF token nothing is saved.
    expect(
      (
        await handleSaveRoute(
          req("/api/notifications/routes/community.level_up", {
            method: "PUT",
            cookie: admin.cookie,
            body: { channelId: PUBLIC_CHANNEL, enabled: true },
          }),
          deps,
          "community.level_up",
        )
      ).status,
    ).toBe(403);

    const saved = await save("community.level_up", { channelId: PUBLIC_CHANNEL, enabled: true });
    expect(saved.status).toBe(200);
    expect(((await bodyOf(saved)).route as { channelId: string }).channelId).toBe(PUBLIC_CHANNEL);
    expect(await countAudit("notification.route.updated")).toBe(1);

    const staff = await save("security.raid_alert", { channelId: STAFF_CHANNEL, enabled: true });
    expect(staff.status).toBe(200);

    // The test notification really reaches Discord.
    const tested = await handleTestRoute(
      post(admin, "/api/notifications/routes/community.level_up/test"),
      deps,
      "community.level_up",
    );
    expect(tested.status).toBe(200);
    expect((await bodyOf(tested)).delivered).toBe(true);
    expect(discord.messages.some((message) => message.channelId === PUBLIC_CHANNEL)).toBe(true);
    expect(await countAudit("notification.test.sent")).toBe(1);

    // A switched-off route records the choice and sends nothing on its own.
    expect((await save("community.poll", { channelId: PUBLIC_CHANNEL, enabled: false })).status).toBe(200);

    const history = await handleListHistory(
      get(admin, "/api/notifications/history?category=community.level_up"),
      deps,
    );
    expect(history.status).toBe(200);
    const historyBody = await bodyOf(history);
    const items = historyBody.items as { id: string; status: string; payload?: unknown }[];
    expect(items.length).toBe(1);
    expect(items[0]?.status).toBe("sent");
    // The message content is never returned to the browser.
    expect(items[0]?.payload).toBeUndefined();
    expect((historyBody.summary7d as Record<string, number>).sent).toBe(1);

    // A delivered notification does not need a retry.
    expect(
      (
        await handleRetryDelivery(
          post(admin, `/api/notifications/history/${items[0]!.id}/retry`),
          deps,
          items[0]!.id,
        )
      ).status,
    ).toBe(409);

    const reset = await handleResetRoute(
      req("/api/notifications/routes/community.level_up", {
        method: "DELETE",
        cookie: admin.cookie,
        csrf: admin.csrf,
      }),
      deps,
      "community.level_up",
    );
    expect(reset.status).toBe(200);
    expect((await bodyOf(reset)).removed).toBe(true);
    expect(await countAudit("notification.route.reset")).toBe(1);
  });

  it("rejects unknown filters in the history", async () => {
    const admin = await login(ADMIN);
    expect(
      (await handleListHistory(get(admin, "/api/notifications/history?status=weird"), deps)).status,
    ).toBe(400);
    expect(
      (await handleListHistory(get(admin, "/api/notifications/history?category=nope"), deps)).status,
    ).toBe(400);
    expect(
      (await handleListHistory(get(admin, "/api/notifications/history?from=not-a-date"), deps)).status,
    ).toBe(400);
  });
});

describe("setup routes", () => {
  beforeEach(() => {
    seedChannelGuild();
  });

  it("plans, confirms and applies a setup without creating anything before confirmation", async () => {
    const owner = await login(OWNER);
    const admin = await login(ADMIN);
    // Only the owner can run the setup, whatever permissions staff hold.
    expect((await handleSetupPlan(get(admin, "/api/setup/plan"), deps)).status).toBe(403);
    expect((await handleSetupPlan(get(owner, "/api/setup/plan"), deps)).status).toBe(200);

    const before = discord.callsTo("createChannel").length;
    const draft = await handleCreateSetupDraft(
      post(owner, "/api/setup/operations", {
        groups: ["SECURITY"],
        staffRoleIds: [STAFF_ROLE],
        rolesToCreate: [],
        items: [
          { key: "category:SECURITY", action: "create" },
          { key: "security-alerts", action: "create" },
          { key: "raid-alerts", action: "create" },
          { key: "verification-logs", action: "skip" },
        ],
      }),
      deps,
    );
    expect(draft.status).toBe(201);
    const operationId = ((await bodyOf(draft)).operation as { id: string }).id;
    // A draft only writes to the database.
    expect(discord.callsTo("createChannel").length).toBe(before);

    // Applying needs the explicit confirmation first.
    expect(
      (await handleApplySetup(post(owner, `/api/setup/operations/${operationId}/apply`), deps, operationId))
        .status,
    ).toBe(409);

    const confirmed = await handleConfirmSetup(
      post(owner, `/api/setup/operations/${operationId}/confirm`),
      deps,
      operationId,
    );
    expect(((await bodyOf(confirmed)).operation as { status: string }).status).toBe("confirmed");
    expect(discord.callsTo("createChannel").length).toBe(before);

    const applied = await handleApplySetup(
      post(owner, `/api/setup/operations/${operationId}/apply`),
      deps,
      operationId,
    );
    expect(applied.status).toBe(200);
    const result = await bodyOf(applied);
    expect((result.summary as { created: number; failed: number }).created).toBe(3);
    expect((result.summary as { created: number; failed: number }).failed).toBe(0);
    expect(discord.callsTo("createChannel").length).toBe(before + 3);

    // The security categories now point at the new staff channels.
    const routes = await bodyOf(await handleListRoutes(get(owner, "/api/notifications/routes"), deps));
    const byCategory = new Map(
      (routes.routes as { category: string; channelId: string | null; enabled: boolean }[]).map((route) => [
        route.category,
        route,
      ]),
    );
    expect(byCategory.get("security.raid_alert")?.channelId).not.toBeNull();
    expect(byCategory.get("security.raid_alert")?.enabled).toBe(true);
    expect(byCategory.get("security.captcha")?.channelId).toBeNull();

    // The created channels are staff-only.
    const created = discord.channels.get(byCategory.get("security.raid_alert")!.channelId!);
    expect(
      created?.overwrites.some(
        (overwrite) => overwrite.id === GUILD && overwrite.deny.includes("ViewChannel"),
      ),
    ).toBe(true);
    expect(await countAudit("channel_setup.applied")).toBe(1);

    const fetched = await handleGetSetupOperation(
      get(owner, `/api/setup/operations/${operationId}`),
      deps,
      operationId,
    );
    expect(((await bodyOf(fetched)).operation as { status: string }).status).toBe("completed");
  });

  it("refuses a setup that would expose staff notifications", async () => {
    const owner = await login(OWNER);
    const response = await handleCreateSetupDraft(
      post(owner, "/api/setup/operations", {
        groups: ["SECURITY"],
        staffRoleIds: [STAFF_ROLE],
        rolesToCreate: [],
        items: [{ key: "security-alerts", action: "create", visibility: "public_chat" }],
      }),
      deps,
    );
    expect(response.status).toBe(400);
  });

  it("lets only the owner create, rename and re-scope a channel", async () => {
    const owner = await login(OWNER);
    const admin = await login(ADMIN);
    const body = {
      kind: "text",
      name: "Server Status",
      parentId: null,
      topic: "Status",
      visibility: "public_readonly",
      staffRoleIds: [],
      links: ["minecraft.offline"],
    };
    expect((await handleCreateChannel(post(admin, "/api/setup/channels", body), deps)).status).toBe(403);

    const created = await handleCreateChannel(post(owner, "/api/setup/channels", body), deps);
    expect(created.status).toBe(201);
    const channelId = (await bodyOf(created)).channelId as string;
    expect(discord.channels.get(channelId)?.name).toBe("server-status");
    // A public channel cannot receive a staff-only category.
    expect(
      (
        await handleCreateChannel(
          post(owner, "/api/setup/channels", { ...body, name: "leaks", links: ["security.raid_alert"] }),
          deps,
        )
      ).status,
    ).toBe(400);
    // A staff-only channel needs a staff role.
    expect(
      (
        await handleCreateChannel(
          post(owner, "/api/setup/channels", {
            ...body,
            name: "staff-room",
            visibility: "staff_only",
            staffRoleIds: [],
          }),
          deps,
        )
      ).status,
    ).toBe(400);

    const renamed = await handleRenameChannel(
      req(`/api/setup/channels/${channelId}`, {
        method: "PATCH",
        cookie: owner.cookie,
        csrf: owner.csrf,
        body: { name: "Status" },
      }),
      deps,
      channelId,
    );
    expect(renamed.status).toBe(200);
    expect(discord.channels.get(channelId)?.name).toBe("status");

    // The channel now carries a non-sensitive route, so it may be restricted.
    const restricted = await handleSetChannelVisibility(
      req(`/api/setup/channels/${channelId}/visibility`, {
        method: "PUT",
        cookie: owner.cookie,
        csrf: owner.csrf,
        body: { visibility: "staff_log", staffRoleIds: [STAFF_ROLE] },
      }),
      deps,
      channelId,
    );
    expect(restricted.status).toBe(200);
    const overwrites = discord.channels.get(channelId)?.overwrites ?? [];
    expect(overwrites.find((overwrite) => overwrite.id === GUILD)?.deny).toContain("ViewChannel");
    expect(overwrites.find((overwrite) => overwrite.id === STAFF_ROLE)?.allow).toContain("ViewChannel");

    // A channel of another server cannot be touched.
    expect(
      (
        await handleRenameChannel(
          req("/api/setup/channels/123456789012345678", {
            method: "PATCH",
            cookie: owner.cookie,
            csrf: owner.csrf,
            body: { name: "x" },
          }),
          deps,
          "123456789012345678",
        )
      ).status,
    ).toBe(400);
    expect(await countAudit("channel.created")).toBe(1);
    expect(await countAudit("channel.renamed")).toBe(1);
    expect(await countAudit("channel.visibility_changed")).toBe(1);
  });
});

describe("community routes", () => {
  it("lets support claim a ticket and a moderator close it", async () => {
    const ticket = await services.tickets.open({
      ownerId: MEMBER,
      type: "general",
      subject: "Help please",
      actorId: MEMBER,
    });
    const support = await login(SUPPORT);
    expect((await handleListTickets(get(support, "/api/community/tickets"), deps)).status).toBe(200);
    expect(
      (await handleGetTicket(get(support, `/api/community/tickets/${ticket.id}`), deps, ticket.id)).status,
    ).toBe(200);
    expect((await handleEngagement(get(support, "/api/community/engagement"), deps)).status).toBe(200);
    const claimed = await handleTicketAction(
      post(support, `/api/community/tickets/${ticket.id}`, { action: "claim" }),
      deps,
      ticket.id,
    );
    expect(((await bodyOf(claimed)).ticket as { status: string }).status).toBe("claimed");

    const mod = await login(MOD);
    const closed = await handleTicketAction(
      post(mod, `/api/community/tickets/${ticket.id}`, { action: "close", reason: "Resolved" }),
      deps,
      ticket.id,
    );
    expect(((await bodyOf(closed)).ticket as { status: string }).status).toBe("closed");
    expect(
      (
        await handleTicketAction(
          post(mod, `/api/community/tickets/${ticket.id}`, { action: "close" }),
          deps,
          ticket.id,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handleTicketAction(
          post(mod, `/api/community/tickets/${ticket.id}`, { action: "archive" }),
          deps,
          ticket.id,
        )
      ).status,
    ).toBe(200);
  });

  it("exposes the economy to staff and adjusts balances for managers", async () => {
    await services.economy.credit({
      discordId: MEMBER,
      amount: 100,
      type: "admin_adjust",
      createdBy: OWNER,
      reason: "Seed",
      idempotencyKey: "seed-1",
    });
    const support = await login(SUPPORT);
    const overview = await bodyOf(
      await handleEconomy(get(support, `/api/community/economy?target=${MEMBER}`), deps),
    );
    expect((overview.account as { balance: number }).balance).toBe(100);
    expect((await handleEconomy(get(support, "/api/community/economy?target=nope"), deps)).status).toBe(400);

    const adjusted = await handleEconomyAdjust(
      post(support, "/api/community/economy", { targetId: MEMBER, amount: 50, reason: "Event prize" }),
      deps,
    );
    expect(adjusted.status).toBe(403);

    const admin = await login(ADMIN);
    const allowed = await handleEconomyAdjust(
      post(admin, "/api/community/economy", { targetId: MEMBER, amount: 50, reason: "Event prize" }),
      deps,
    );
    expect(((await bodyOf(allowed)).account as { balance: number }).balance).toBe(150);
    expect(
      (
        await handleEconomyAdjust(
          post(admin, "/api/community/economy", { targetId: MEMBER, amount: 0, reason: "Nothing" }),
          deps,
        )
      ).status,
    ).toBe(400);

    const item = await handleCreateShopItem(
      post(admin, "/api/community/economy/shop", {
        name: "VIP",
        price: 500,
        type: "role",
        roleId: "910000000000000009",
      }),
      deps,
    );
    expect(item.status).toBe(201);
  });

  it("runs polls and giveaways", async () => {
    const admin = await login(ADMIN);
    const poll = await handleCreatePoll(
      post(admin, "/api/community/polls", {
        channelId: STAFF_CHANNEL,
        question: "Which map?",
        options: ["A", "B"],
      }),
      deps,
    );
    expect(poll.status).toBe(201);
    const pollId = ((await bodyOf(poll)).poll as { id: string }).id;
    expect(
      (
        await handleCreatePoll(
          post(admin, "/api/community/polls", {
            channelId: STAFF_CHANNEL,
            question: "Which map?",
            options: ["A"],
          }),
          deps,
        )
      ).status,
    ).toBe(400);
    const closed = await handleClosePoll(post(admin, `/api/community/polls/${pollId}`), deps, pollId);
    expect(closed.status).toBe(200);

    const giveaway = await handleCreateGiveaway(
      post(admin, "/api/community/giveaways", {
        channelId: STAFF_CHANNEL,
        title: "Rank giveaway",
        prize: "VIP",
        durationMinutes: 60,
      }),
      deps,
    );
    expect(giveaway.status).toBe(201);
    const giveawayId = ((await bodyOf(giveaway)).giveaway as { id: string }).id;
    const listed = await bodyOf(
      await handleListGiveaways(get(admin, "/api/community/giveaways?status=active"), deps),
    );
    expect(listed.total).toBe(1);
    const ended = await handleGiveawayAction(
      post(admin, `/api/community/giveaways/${giveawayId}`, { action: "end" }),
      deps,
      giveawayId,
    );
    expect(ended.status).toBe(200);
    expect(((await bodyOf(ended)).giveaway as { status: string }).status).toBe("ended");
  });
});

describe("administration routes", () => {
  it("keeps tenant members in the app connection and reads only their profiles through auth", async () => {
    let appUserReads = 0;
    let authUserReads = 0;
    const proxyDatabase = (database: Database, onUsersRead: () => void, denyUsers: boolean): Database =>
      new Proxy(database as object, {
        get(target, property) {
          const value = Reflect.get(target, property, target) as unknown;
          if (property !== "select" || typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const query = Reflect.apply(value, target, args) as object;
            return new Proxy(query, {
              get(builder, method) {
                const builderValue = Reflect.get(builder, method, builder) as unknown;
                if (method === "from" && typeof builderValue === "function") {
                  return (table: unknown) => {
                    if (table === users) {
                      onUsersRead();
                      if (denyUsers) throw new Error("The app connection must not query public.users");
                    }
                    return Reflect.apply(builderValue, builder, [table]);
                  };
                }
                return typeof builderValue === "function" ? builderValue.bind(builder) : builderValue;
              },
            });
          };
        },
      }) as Database;
    const appDb = proxyDatabase(db, () => appUserReads++, true);
    const authDb = proxyDatabase(db, () => authUserReads++, false);
    const splitDeps: RouteDeps = {
      services: {
        ...services,
        database: { ...services.database, db: appDb },
        authDatabase: { ...services.authDatabase, db: authDb },
      },
    };
    const owner = await login(OWNER);
    const [administrators, members] = await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: GUILD }, () =>
      Promise.all([
        handleListAdministrators(get(owner, "/api/admin/roles"), splitDeps),
        handleListMembers(get(owner, "/api/admin/members"), splitDeps),
      ]),
    );

    expect(administrators.status).toBe(200);
    expect(members.status).toBe(200);
    expect(appUserReads).toBe(0);
    expect(authUserReads).toBeGreaterThan(0);
  });

  it("keeps role management with the owner and revokes sessions on demotion", async () => {
    const admin = await login(ADMIN);
    expect((await handleListAdministrators(get(admin, "/api/admin/roles"), deps)).status).toBe(200);
    expect(
      (
        await handleRoleAction(
          post(admin, "/api/admin/roles", {
            action: "assign",
            discordId: SUPPORT,
            role: "MODERATOR",
            reason: "Promotion",
          }),
          deps,
        )
      ).status,
    ).toBe(403);

    const owner = await login(OWNER);
    expect(
      (
        await handleRoleAction(
          post(owner, "/api/admin/roles", {
            action: "assign",
            discordId: SUPPORT,
            role: "OWNER",
            reason: "Takeover",
          }),
          deps,
        )
      ).status,
    ).toBe(400);
    const assigned = await handleRoleAction(
      post(owner, "/api/admin/roles", {
        action: "assign",
        discordId: SUPPORT,
        role: "MODERATOR",
        reason: "Promotion",
      }),
      deps,
    );
    expect(((await bodyOf(assigned)).roles as string[]).sort()).toEqual(["MODERATOR", "SUPPORT"]);

    const support = await login(SUPPORT);
    expect((await handleListCases(get(support, "/api/moderation/cases"), deps)).status).toBe(200);
    const revoked = await handleRoleAction(
      post(owner, "/api/admin/roles", {
        action: "revoke",
        discordId: SUPPORT,
        role: "MODERATOR",
        reason: "Demotion",
      }),
      deps,
    );
    expect((await bodyOf(revoked)).sessionsRevoked as number).toBeGreaterThanOrEqual(1);
    expect((await handleListCases(get(support, "/api/moderation/cases"), deps)).status).toBe(401);
    expect(
      (
        await handleRoleAction(
          post(owner, "/api/admin/roles", {
            action: "revoke",
            discordId: SUPPORT,
            role: "MODERATOR",
            reason: "Again",
          }),
          deps,
        )
      ).status,
    ).toBe(404);
  });

  it("lists members, role history and the audit log by permission", async () => {
    await login(MOD);
    const mod = await login(MOD);
    expect((await handleListAudit(get(mod, "/api/admin/audit"), deps)).status).toBe(403);
    expect((await handleListMembers(get(mod, "/api/admin/members?search=user"), deps)).status).toBe(200);

    const head = await login(HEAD_MOD);
    const audit = await bodyOf(
      await handleListAudit(get(head, "/api/admin/audit?action=auth.login&pageSize=100"), deps),
    );
    expect((audit.items as unknown[]).length).toBeGreaterThanOrEqual(3);
    expect((await handleListAudit(get(head, "/api/admin/audit?from=yesterday"), deps)).status).toBe(400);
    expect(
      (await handleListRoleHistory(get(head, `/api/admin/roles/history?discordId=${MOD}`), deps)).status,
    ).toBe(200);
  });

  it("lets a user see and revoke their own sessions only", async () => {
    const first = await login(MOD);
    const second = await login(MOD);
    const listed = await bodyOf(await handleListSessions(get(first, "/api/admin/sessions"), deps));
    expect((listed.items as { current: boolean }[]).filter((item) => item.current)).toHaveLength(1);

    const forbidden = await handleRevokeSessions(
      post(first, "/api/admin/sessions", { discordId: HEAD_MOD, reason: "Not mine" }),
      deps,
    );
    expect(forbidden.status).toBe(403);

    const other = (listed.items as { id: string; current: boolean }[]).find((item) => !item.current);
    expect(other).toBeDefined();
    const revoked = await handleRevokeSessions(
      post(first, "/api/admin/sessions", { sessionId: other?.id }),
      deps,
    );
    expect(revoked.status).toBe(200);
    expect((await handleListSessions(get(second, "/api/admin/sessions"), deps)).status).toBe(401);

    const all = await handleRevokeSessions(
      post(first, "/api/admin/sessions", { reason: "Cleaning up" }),
      deps,
    );
    expect((await bodyOf(all)).revoked as number).toBe(1);
    expect((await handleListSessions(get(first, "/api/admin/sessions"), deps)).status).toBe(401);
    expect((await handleListSessions(get(second, "/api/admin/sessions"), deps)).status).toBe(401);
  });

  it("creates, verifies and prunes backups", async () => {
    const head = await login(HEAD_MOD);
    expect(
      (await handleBackupAction(post(head, "/api/admin/backups", { action: "create" }), deps)).status,
    ).toBe(403);

    const owner = await login(OWNER);
    const created = await handleBackupAction(post(owner, "/api/admin/backups", { action: "create" }), deps);
    expect(created.status).toBe(201);
    const result = await bodyOf(created);
    expect(result.verified).toBe(true);
    const fileName = result.fileName as string;

    const verified = await handleBackupAction(
      post(owner, "/api/admin/backups", { action: "verify", fileName }),
      deps,
    );
    expect(verified.status).toBe(200);
    expect((await bodyOf(verified)).ok).toBe(true);

    expect(
      (
        await handleBackupAction(
          post(owner, "/api/admin/backups", {
            action: "verify",
            fileName: "guardian-20200101T000000Z.mgbak",
          }),
          deps,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handleBackupAction(
          post(owner, "/api/admin/backups", { action: "verify", fileName: "../../etc/passwd" }),
          deps,
        )
      ).status,
    ).toBe(400);
    expect(
      (await handleBackupAction(post(owner, "/api/admin/backups", { action: "prune" }), deps)).status,
    ).toBe(200);
    expect(await countAudit("backup.created")).toBe(1);
  });

  it("reports the scheduled jobs and the database latency", async () => {
    const head = await login(HEAD_MOD);
    const response = await handleSystem(get(head, "/api/admin/system"), deps);
    expect(response.status).toBe(200);
    const body = await bodyOf(response);
    expect((body.database as { latencyMs: number }).latencyMs).toBeGreaterThanOrEqual(0);
    expect((body.runtime as { guildId: string }).guildId).toBe(GUILD);
  });
});

describe("analytics routes", () => {
  it("serves each section to permitted staff", async () => {
    const head = await login(HEAD_MOD);
    for (const section of ["overview", "moderation", "security", "community", "minecraft", "operations"]) {
      const response = await handleAnalytics(get(head, `/api/analytics/${section}?days=7`), deps, section);
      expect(response.status).toBe(200);
    }
    expect((await handleAnalytics(get(head, "/api/analytics/unknown"), deps, "unknown")).status).toBe(404);
    expect(
      (await handleAnalytics(get(head, "/api/analytics/overview?days=0"), deps, "overview")).status,
    ).toBe(400);

    const activity = await handleActivity(get(head, "/api/analytics/activity?granularity=day&days=7"), deps);
    expect(((await bodyOf(activity)).buckets as unknown[]).length).toBe(8);
    expect((await handleActivity(get(head, "/api/analytics/activity?granularity=minute"), deps)).status).toBe(
      400,
    );
  });

  it("refuses a moderator without the analytics permission", async () => {
    const mod = await login(MOD);
    expect((await handleAnalytics(get(mod, "/api/analytics/overview"), deps, "overview")).status).toBe(403);
  });
});

describe("plan entitlements", () => {
  it("refuses a feature the tenant's plan switches off", async () => {
    const jar = await login(OWNER);
    const allowed = await handleListTickets(get(jar, "/api/community/tickets"), deps);
    expect(allowed.status).toBe(200);

    await db.insert(tenantFeatureEntitlements).values({
      tenantId: TEST_TENANT_ID,
      feature: "tickets.support",
      enabled: false,
      grantedBy: "test",
    });

    const denied = await handleListTickets(get(jar, "/api/community/tickets"), deps);
    expect(denied.status).toBe(402);
    const body = await bodyOf(denied);
    expect((body.error as { code: string }).code).toBe("FORBIDDEN");
    expect((body.error as { details?: unknown }).details).toEqual({ feature: "tickets.support" });
  });

  it("enforces the Minecraft server slot limit before a server is created", async () => {
    const jar = await login(OWNER);
    await db.insert(tenantFeatureEntitlements).values({
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.servers",
      enabled: true,
      limitValue: 0,
      grantedBy: "test",
    });

    const response = await handleCreateServer(
      post(jar, "/api/minecraft/servers", {
        name: "Survival",
        edition: "java",
        address: "127.0.0.1",
        port: 25565,
      }),
      deps,
    );
    expect(response.status).toBe(402);
    const body = await bodyOf(response);
    expect((body.error as { details?: { feature?: string; limit?: number } }).details).toMatchObject({
      feature: "minecraft.servers",
      limit: 0,
    });
  });
});

describe("platform console", () => {
  it("monitors every tenant but is closed to anyone else", async () => {
    const owner = await login(OWNER);
    const list = await handlePlatformTenants(get(owner, "/api/platform/tenants"), deps);
    expect(list.status).toBe(200);
    expect(((await bodyOf(list)) as { items: unknown[] }).items.length).toBeGreaterThan(0);

    const detail = await handlePlatformTenant(
      get(owner, `/api/platform/tenants/${TEST_TENANT_ID}`),
      deps,
      TEST_TENANT_ID,
    );
    expect(detail.status).toBe(200);
    const body = await bodyOf(detail);
    expect(body.tenant).toMatchObject({ id: TEST_TENANT_ID });
    // Monitoring data, not a way in: no tenant dashboard session is created.
    expect(body.audit).toBeDefined();

    const admin = await login(ADMIN);
    expect((await handlePlatformTenants(get(admin, "/api/platform/tenants"), deps)).status).toBe(403);
    expect((await handlePlatformPlans(get(admin, "/api/platform/plans"), deps)).status).toBe(403);
  });

  it("exposes the seeded plan matrix and a tenant action endpoint", async () => {
    const owner = await login(OWNER);
    const catalog = await handlePlatformPlans(get(owner, "/api/platform/plans"), deps);
    expect(catalog.status).toBe(200);
    const body = (await bodyOf(catalog)) as {
      plans: { code: string; entitlements: { feature: string; enabled: boolean }[] }[];
    };
    expect(body.plans.some((plan) => plan.code === "free")).toBe(true);
    expect(body.plans[0]?.entitlements.length ?? 0).toBeGreaterThan(0);

    const base = join(process.cwd(), "apps/dashboard/src/app/api/platform");
    expect(existsSync(join(base, "plans/[code]/route.ts"))).toBe(false);
    expect(existsSync(join(base, "tenants/[id]/entitlements/route.ts"))).toBe(false);
    const tenantRoute = readFileSync(join(base, "tenants/[id]/route.ts"), "utf8");
    expect(tenantRoute).toMatch(/export async function PATCH/);
    expect(tenantRoute).not.toMatch(/export async function DELETE/);
  });
});

describe("tenant selection form security", () => {
  function form(
    jar: Jar | null,
    tenantId: string,
    csrf: string,
    options: { origin?: string | null; fetchSite?: string; next?: string } = {},
  ): Request {
    const headers = new Headers();
    if (jar) headers.set("cookie", jar.cookie);
    if (options.origin !== null) headers.set("origin", options.origin ?? APP_URL);
    if (options.fetchSite) headers.set("sec-fetch-site", options.fetchSite);
    return new Request(`${APP_URL}/api/tenants/select`, {
      method: "POST",
      headers,
      body: new URLSearchParams({ tenant: tenantId, csrf, next: options.next ?? "/onboarding" }),
    });
  }

  it("switches only to an accessible tenant with a real session and form CSRF token", async () => {
    const other = (
      await ensureTenant(db, { guildId: "900000000000000002", name: "Other", guildOwnerDiscordId: ADMIN })
    ).tenant;
    await upsertTenantMember(db, {
      tenantId: other.id,
      discordId: OWNER,
      role: "TENANT_VIEWER",
      grantedBy: ADMIN,
    });
    const owner = await login(OWNER);
    const success = await handleTenantSelect(form(owner, other.id, owner.csrf), deps);
    expect(success.status).toBe(303);
    expect(cookieValue(success, "mg_tenant")).toBe(other.id);
    expect(success.headers.get("location")).toBe("/onboarding");
    expect((await handleTenantSelect(form(owner, other.id, "wrong"), deps)).status).toBe(403);
    expect((await handleTenantSelect(form(null, other.id, owner.csrf), deps)).status).toBe(401);
    const admin = await login(ADMIN);
    expect((await handleTenantSelect(form(admin, other.id, admin.csrf), deps)).status).toBe(403);
  });

  it("accepts exact origin or browser-proven same-origin null/missing origin, only with CSRF", async () => {
    const owner = await login(OWNER);
    for (const origin of [null, "null"]) {
      expect(
        (
          await handleTenantSelect(
            form(owner, TEST_TENANT_ID, owner.csrf, { origin, fetchSite: "same-origin" }),
            deps,
          )
        ).status,
      ).toBe(303);
      expect(
        (
          await handleTenantSelect(
            form(owner, TEST_TENANT_ID, "wrong", { origin, fetchSite: "same-origin" }),
            deps,
          )
        ).status,
      ).toBe(403);
      expect(
        (await handleTenantSelect(form(owner, TEST_TENANT_ID, owner.csrf, { origin }), deps)).status,
      ).toBe(403);
      expect(
        (
          await handleTenantSelect(
            form(owner, TEST_TENANT_ID, owner.csrf, { origin, fetchSite: "cross-site" }),
            deps,
          )
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await handleTenantSelect(
          form(owner, TEST_TENANT_ID, owner.csrf, {
            origin: "https://evil.example",
            fetchSite: "same-origin",
          }),
          deps,
        )
      ).status,
    ).toBe(403);
  });

  it("does not redirect form submissions to external or backslash destinations", async () => {
    const owner = await login(OWNER);
    for (const next of ["https://evil.example", "//evil.example", "/\\evil.example"]) {
      const response = await handleTenantSelect(form(owner, TEST_TENANT_ID, owner.csrf, { next }), deps);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/");
    }
  });
});

describe("platform tenant management", () => {
  const path = `/api/platform/tenants/${TEST_TENANT_ID}`;
  const payload = (action: string, extra: Record<string, unknown> = {}) => ({
    action,
    confirmTenantId: TEST_TENANT_ID,
    reason: "Reviewed by operator",
    ...extra,
  });
  const patch = (jar: Jar, body: unknown, overrides: Partial<RequestOptions> = {}) =>
    req(path, { method: "PATCH", cookie: jar.cookie, csrf: jar.csrf, body, ...overrides });

  it("requires the configured owner, CSRF, same origin and exact target confirmation", async () => {
    const owner = await login(OWNER);
    const admin = await login(ADMIN);
    expect(
      (await handlePlatformTenantAction(patch(admin, payload("suspend")), deps, TEST_TENANT_ID)).status,
    ).toBe(403);
    expect(
      (
        await handlePlatformTenantAction(
          patch(owner, payload("suspend"), { csrf: "wrong" }),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handlePlatformTenantAction(
          patch(owner, payload("suspend"), { origin: "https://evil.example" }),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handlePlatformTenantAction(
          patch(owner, payload("suspend", { confirmTenantId: "00000000-0000-4000-8000-000000000099" })),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(400);
    const authenticated = await services.auth.authenticate(
      decodeURIComponent(admin.cookie.slice("mg_session=".length)),
    );
    if (!authenticated) throw new Error("missing admin session");
    const tenantSession = await services.auth.resolveTenant(authenticated, null);
    const forgedDeps = { services, session: { ...tenantSession, isOwner: true } };
    expect(
      (await handlePlatformTenantAction(patch(admin, payload("suspend")), forgedDeps, TEST_TENANT_ID)).status,
    ).toBe(403);
  });

  it("suspends and reactivates with platform and tenant audit entries", async () => {
    const owner = await login(OWNER);
    expect(
      (await handlePlatformTenantAction(patch(owner, payload("suspend")), deps, TEST_TENANT_ID)).status,
    ).toBe(200);
    const row = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM tenants WHERE id = $1",
      [TEST_TENANT_ID],
    );
    expect(row.rows[0]?.status).toBe("suspended");
    expect(
      (await handlePlatformTenantAction(patch(owner, payload("reactivate")), deps, TEST_TENANT_ID)).status,
    ).toBe(200);
    expect(
      (
        await testDb.handle.pool.query<{ status: string }>("SELECT status FROM tenants WHERE id = $1", [
          TEST_TENANT_ID,
        ])
      ).rows[0]?.status,
    ).toBe("active");
    const audit = await testDb.handle.pool.query<{
      tenant_id: string | null;
      action: string;
      actor_id: string;
    }>(
      "SELECT tenant_id, action, actor_id FROM audit_logs WHERE action LIKE 'platform.tenant.%' ORDER BY created_at",
    );
    expect(audit.rows).toEqual([
      { tenant_id: TEST_TENANT_ID, action: "platform.tenant.suspend", actor_id: OWNER },
      { tenant_id: TEST_TENANT_ID, action: "platform.tenant.reactivate", actor_id: OWNER },
    ]);
    expect(
      (
        await testDb.handle.pool.query(
          "SELECT id FROM tenant_audit_logs WHERE tenant_id = $1 AND action LIKE 'platform.tenant.%'",
          [TEST_TENANT_ID],
        )
      ).rowCount,
    ).toBe(2);
  });

  it("changes only the confirmed tenant and rejects invalid or conflicting actions", async () => {
    const other = await ensureTenant(db, {
      guildId: "900000000000000002",
      name: "Other",
      guildOwnerDiscordId: ADMIN,
    });
    const owner = await login(OWNER);
    const otherPath = `/api/platform/tenants/${other.tenant.id}`;
    const actOther = (body: unknown) =>
      handlePlatformTenantAction(
        req(otherPath, { method: "PATCH", cookie: owner.cookie, csrf: owner.csrf, body }),
        deps,
        other.tenant.id,
      );
    expect(
      (await actOther({ action: "suspend", confirmTenantId: other.tenant.id, reason: "Reviewed change" }))
        .status,
    ).toBe(200);
    expect(
      (await actOther({ action: "suspend", confirmTenantId: other.tenant.id, reason: "Reviewed change" }))
        .status,
    ).toBe(409);
    const statuses = await testDb.handle.pool.query<{ id: string; status: string }>(
      "SELECT id, status FROM tenants WHERE id = ANY($1::uuid[])",
      [[TEST_TENANT_ID, other.tenant.id]],
    );
    expect(statuses.rows.find((row) => row.id === TEST_TENANT_ID)?.status).toBe("active");
    expect(statuses.rows.find((row) => row.id === other.tenant.id)?.status).toBe("suspended");
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("set_override", {
              feature: "no.such.feature",
              enabled: true,
              limitValue: 0,
              expiresAt: null,
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("set_override", {
              feature: "minecraft.servers",
              enabled: true,
              limitValue: -1,
              expiresAt: null,
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("assign_plan", {
              planId: "00000000-0000-4000-8000-000000000099",
              trial: true,
              expiresAt: null,
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("set_override", {
              feature: "minecraft.servers",
              enabled: true,
              limitValue: 1,
              expiresAt: "2000-01-01T00:00:00Z",
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(400);
  });

  it("rolls back status and both audit entries if tenant audit insertion fails", async () => {
    const owner = await login(OWNER);
    await testDb.handle.pool.query(
      `CREATE FUNCTION test_fail_tenant_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$`,
    );
    await testDb.handle.pool.query(
      "CREATE TRIGGER test_fail_tenant_audit BEFORE INSERT ON tenant_audit_logs FOR EACH ROW EXECUTE FUNCTION test_fail_tenant_audit()",
    );
    try {
      expect(
        (await handlePlatformTenantAction(patch(owner, payload("suspend")), deps, TEST_TENANT_ID)).status,
      ).toBe(500);
      expect(
        (
          await testDb.handle.pool.query<{ status: string }>("SELECT status FROM tenants WHERE id = $1", [
            TEST_TENANT_ID,
          ])
        ).rows[0]?.status,
      ).toBe("active");
      expect(
        (await testDb.handle.pool.query("SELECT id FROM audit_logs WHERE action = 'platform.tenant.suspend'"))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await testDb.handle.pool.query(
            "SELECT id FROM tenant_audit_logs WHERE action = 'platform.tenant.suspend'",
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      await testDb.handle.pool.query("DROP TRIGGER test_fail_tenant_audit ON tenant_audit_logs");
      await testDb.handle.pool.query("DROP FUNCTION test_fail_tenant_audit()");
    }
  });

  it("assigns a manual plan and applies and removes a tenant-specific override with audit history", async () => {
    const owner = await login(OWNER);
    const plan = await testDb.handle.pool.query<{ id: string }>(
      "INSERT INTO plans (code, name, created_by) VALUES ('custom-test', 'Custom', $1) RETURNING id",
      [OWNER],
    );
    const planId = plan.rows[0]!.id;
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("assign_plan", {
              planId,
              trial: true,
              expiresAt: new Date(Date.now() + 86400000).toISOString(),
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(200);
    const history = await testDb.handle.pool.query<{ status: string; source: string }>(
      "SELECT status, source FROM tenant_subscriptions WHERE tenant_id = $1 ORDER BY created_at",
      [TEST_TENANT_ID],
    );
    expect(history.rows).toEqual([
      { status: "canceled", source: "default" },
      { status: "trialing", source: "manual" },
    ]);
    expect(
      (
        await handlePlatformTenantAction(
          patch(
            owner,
            payload("set_override", {
              feature: "minecraft.servers",
              enabled: true,
              limitValue: 10,
              expiresAt: null,
            }),
          ),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(200);
    expect(
      (await services.entitlements.resolve(TEST_TENANT_ID)).entitlements["minecraft.servers"],
    ).toMatchObject({ enabled: true, limitValue: 10, source: "override" });
    expect(
      (
        await handlePlatformTenantAction(
          patch(owner, payload("remove_override", { feature: "minecraft.servers" })),
          deps,
          TEST_TENANT_ID,
        )
      ).status,
    ).toBe(200);
    expect(
      (await services.entitlements.resolve(TEST_TENANT_ID)).entitlements["minecraft.servers"].source,
    ).not.toBe("override");
    expect(
      (
        await testDb.handle.pool.query(
          "SELECT id FROM audit_logs WHERE action IN ('platform.tenant.assign_plan', 'platform.tenant.set_override', 'platform.tenant.remove_override')",
        )
      ).rowCount,
    ).toBe(3);
  });
});

describe("cross-tenant boundary", () => {
  const OTHER_GUILD = "900000000000000002";

  /** Handlers are called directly here, so set the scope `withServices` sets. */
  function inTenant<T>(tenantId: string, guildId: string, fn: () => Promise<T>): Promise<T> {
    return runWithTenant({ tenantId, guildId }, fn);
  }

  async function addOtherTenant(): Promise<{ id: string }> {
    const other = await ensureTenant(db, {
      guildId: OTHER_GUILD,
      name: "Someone else's server",
      guildOwnerDiscordId: MEMBER,
    });
    return { id: other.tenant.id };
  }

  it("gives the platform owner no tenant powers without a membership", async () => {
    const owner = await login(OWNER);
    expect(
      (
        await inTenant(TEST_TENANT_ID, GUILD, () =>
          handleListCases(get(owner, "/api/moderation/cases"), deps),
        )
      ).status,
    ).toBe(200);

    // A second server exists, so the legacy single-server fallback is off.
    const other = await addOtherTenant();
    await db.delete(tenantMembers).where(eq(tenantMembers.tenantId, TEST_TENANT_ID));
    const again = await login(OWNER);

    // No membership anywhere: the tenant dashboard is closed to the operator.
    const noTenant = await handleListCases(get(again, "/api/moderation/cases"), deps);
    expect(noTenant.status).toBe(409);
    const foreign = await inTenant(other.id, OTHER_GUILD, () =>
      handleListCases(req("/api/moderation/cases", { cookie: again.cookie }), deps),
    );
    expect(foreign.status).toBe(409);
    // The platform console remains available.
    expect((await handlePlatformTenants(get(again, "/api/platform/tenants"), deps)).status).toBe(200);
  });

  it("cannot be handed another tenant by the tenant cookie", async () => {
    const other = await addOtherTenant();
    const owner = await login(OWNER);
    const cookie = `${owner.cookie}; mg_tenant=${other.id}`;

    const response = await inTenant(TEST_TENANT_ID, GUILD, () =>
      handleListCases(req("/api/moderation/cases", { cookie }), deps),
    );
    // The cookie is only a preference: the request stays in the tenant the
    // session is allowed to use.
    expect(response.status).toBe(200);
  });

  it("lets the platform owner act only with the role a membership gives", async () => {
    const other = await addOtherTenant();
    await runWithTenant({ tenantId: other.id, guildId: OTHER_GUILD }, () =>
      upsertTenantMember(db, {
        tenantId: other.id,
        discordId: OWNER,
        role: "TENANT_VIEWER",
        grantedBy: MEMBER,
      }),
    );

    const owner = await login(OWNER);
    const cookie = `${owner.cookie}; mg_tenant=${other.id}`;
    // A viewer may read, not moderate.
    const list = await inTenant(other.id, OTHER_GUILD, () =>
      handleListCases(req("/api/moderation/cases", { cookie }), deps),
    );
    expect(list.status).toBe(200);
    const ban = await handleModerationAction(
      req("/api/moderation/actions", {
        method: "POST",
        cookie,
        csrf: owner.csrf,
        body: { action: "ban", targetId: "700000000000000007", reason: "nope" },
      }),
      deps,
    );
    expect(ban.status).toBe(403);
  });
});
