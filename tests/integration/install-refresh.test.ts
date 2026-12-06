import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabase,
  ensureTenant,
  getTenantById,
  getTenantMember,
  type Database,
  type DatabaseHandle,
} from "@guardian/database";
import { createLogger } from "@guardian/shared";
import {
  DISCORD_BOT_REQUIRED_PERMISSIONS,
  DISCORD_PERMISSION_BITS,
  discordBotPermissionsBitfield,
} from "@guardian/config";
import { TenantInstallService } from "../../apps/dashboard/src/server/install.js";
import {
  createTestDatabase,
  TEST_TENANT_ID,
  TEST_TENANT_GUILD_ID,
  type TestDatabase,
} from "../helpers/postgres.js";

let testDb: TestDatabase;
let db: Database;
let appRuntime: DatabaseHandle;
let authRuntime: DatabaseHandle;
let installerSessionId: string;
const CONTEXT_KEY = Buffer.from("integration-test-tenant-context-key-is-32-bytes-minimum");
const APP_PASSWORD = "guardian_app_test_only";
const AUTH_PASSWORD = "guardian_auth_test_only";
const guildB = "900000000000000002";
const bot = "900000000000000003";
const role = "900000000000000004";
const logger = createLogger({ service: "install-refresh-test", level: "fatal" });

function urlForRole(databaseUrl: string, roleName: string, password: string): string {
  const url = new URL(databaseUrl);
  url.username = roleName;
  url.password = password;
  return url.toString();
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  appRuntime = createDatabase({
    connectionString: urlForRole(testDb.url, "guardian_app", APP_PASSWORD),
    max: 2,
    tenantContextSecret: CONTEXT_KEY,
    tenantContextRole: "guardian_app",
    tenantContextKeyId: "current",
  });
  authRuntime = createDatabase({
    connectionString: urlForRole(testDb.url, "guardian_auth", AUTH_PASSWORD),
    max: 2,
  });
});
afterAll(async () => {
  await appRuntime?.close();
  await authRuntime?.close();
  await testDb.stop();
});
beforeEach(async () => {
  await testDb.reset();
  const user = await testDb.handle.pool.query<{ id: string }>(
    "INSERT INTO users (discord_id) VALUES ($1) RETURNING id",
    ["900000000000000008"],
  );
  const session = await testDb.handle.pool.query<{ id: string }>(
    `INSERT INTO dashboard_sessions (token_hash, user_id, discord_id, tenant_id, csrf_token, expires_at)
     VALUES ('install-session-test', $1, $2, $3, 'csrf-test', now() + interval '1 day') RETURNING id`,
    [user.rows[0]!.id, "900000000000000008", TEST_TENANT_ID],
  );
  installerSessionId = session.rows[0]!.id;
});

function service(fetchImpl: typeof fetch): TenantInstallService {
  return new TenantInstallService({
    db,
    authDb: db,
    botToken: "test-token",
    clientId: bot,
    appUrl: "https://example.test",
    logger,
    fetchImpl,
  });
}
function restrictedService(fetchImpl: typeof fetch): TenantInstallService {
  return new TenantInstallService({
    db: appRuntime.db,
    authDb: authRuntime.db,
    botToken: "test-token",
    clientId: bot,
    appUrl: "https://example.test",
    logger,
    fetchImpl,
  });
}

function response(value: unknown, status = 200): Response {
  return Response.json(value, { status });
}

describe("Discord installation status refresh", () => {
  it("uses the selected guild and bot's roles rather than the user guilds endpoint", async () => {
    const other = (await ensureTenant(db, { guildId: guildB, name: "B", guildOwnerDiscordId: bot })).tenant;
    const tenant = (await getTenantById(db, TEST_TENANT_ID))!;
    const paths: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      paths.push(path);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bot test-token");
      if (path === `/guilds/${tenant.guildId}`)
        return response({ id: tenant.guildId, name: "A", owner_id: "900000000000000005", icon: null });
      if (path === "/users/@me") return response({ id: bot });
      if (path === `/guilds/${tenant.guildId}/members/${bot}`)
        return response({ user: { id: bot }, roles: [role] });
      if (path === `/guilds/${tenant.guildId}/roles`)
        return response([
          { id: tenant.guildId, permissions: DISCORD_PERMISSION_BITS.VIEW_CHANNEL.toString() },
          {
            id: role,
            permissions: (discordBotPermissionsBitfield() & ~DISCORD_PERMISSION_BITS.VIEW_CHANNEL).toString(),
          },
        ]);
      throw new Error(`unexpected request ${path}`);
    };
    const result = await service(fetchImpl).refreshTenant(tenant);
    expect(result.installed).toBe(true);
    expect(result.missingPermissions).toEqual([]);
    expect(paths).not.toContain("/users/@me/guilds");
    expect((await getTenantById(db, TEST_TENANT_ID))?.botInstalled).toBe(true);
    expect(await getTenantById(db, other.id)).toMatchObject({ botInstalled: other.botInstalled, name: "B" });
  });

  it("reports missing guild-level permissions without inventing Administrator", async () => {
    const tenant = (await getTenantById(db, TEST_TENANT_ID))!;
    const fetchImpl: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      if (path === `/guilds/${tenant.guildId}`)
        return response({ id: tenant.guildId, name: "A", owner_id: "900000000000000005" });
      if (path === "/users/@me") return response({ id: bot });
      if (path.endsWith(`/members/${bot}`)) return response({ user: { id: bot }, roles: [] });
      if (path.endsWith("/roles")) return response([{ id: tenant.guildId, permissions: "0" }]);
      throw new Error("unexpected request");
    };
    expect((await service(fetchImpl).refreshTenant(tenant)).missingPermissions).toEqual([
      ...DISCORD_BOT_REQUIRED_PERMISSIONS,
    ]);
  });

  it("marks a missing guild absent but preserves prior state on Discord failure or malformed membership", async () => {
    const tenant = (await getTenantById(db, TEST_TENANT_ID))!;
    expect(
      (await service(async () => response({ message: "unknown guild" }, 404)).refreshTenant(tenant))
        .installed,
    ).toBe(false);
    const afterMissing = (await getTenantById(db, TEST_TENANT_ID))!;
    await expect(
      service(async () => response({ message: "Discord unavailable" }, 503)).refreshTenant(afterMissing),
    ).rejects.toThrow();
    expect((await getTenantById(db, TEST_TENANT_ID))?.botInstalled).toBe(false);
    const fetchImpl: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      if (path === `/guilds/${TEST_TENANT_GUILD_ID}`)
        return response({ id: TEST_TENANT_GUILD_ID, name: "A" });
      if (path === "/users/@me") return response({ id: bot });
      if (path.endsWith(`/members/${bot}`)) return response({ user: { id: bot }, roles: [role] });
      if (path.endsWith("/roles")) return response([{ id: TEST_TENANT_GUILD_ID, permissions: "0" }]);
      throw new Error("unexpected request");
    };
    await expect(service(fetchImpl).refreshTenant(afterMissing)).rejects.toThrow();
    expect((await getTenantById(db, TEST_TENANT_ID))?.botInstalled).toBe(false);
  });
});

describe("Discord bot installation completion", () => {
  const installer = "900000000000000008";
  const targetGuild = "900000000000000009";
  const guildOwner = "900000000000000010";

  async function started() {
    return restrictedService(async () => response({})).begin({
      discordUserId: installer,
      guildId: targetGuild,
    });
  }

  it("binds state to the initiating Discord user and rejects an account switch", async () => {
    const flow = await started();
    await expect(
      restrictedService(async () => {
        throw new Error("Discord must not be called for a switched account");
      }).complete({
        state: flow.state,
        guildId: targetGuild,
        installerDiscordId: "900000000000000011",
        sessionId: installerSessionId,
        cookieStateHash: flow.stateHash,
      }),
    ).rejects.toThrow(/account changed/);
  });

  it("verifies guild and bot membership with bot-authenticated endpoints, never user guilds", async () => {
    const flow = await started();
    const paths: string[] = [];
    const allPermissions = discordBotPermissionsBitfield().toString();
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname.replace("/api/v10", "");
      paths.push(path);
      expect(new Headers(init?.headers).get("authorization")).toBe("Bot test-token");
      if (path === `/guilds/${targetGuild}`) {
        return response({ id: targetGuild, name: "Install Test", owner_id: guildOwner, icon: null });
      }
      if (path === "/users/@me") return response({ id: bot });
      if (path === `/guilds/${targetGuild}/members/${bot}`)
        return response({ user: { id: bot }, roles: [role] });
      if (path === `/guilds/${targetGuild}/roles`) {
        return response([
          { id: targetGuild, permissions: "0" },
          { id: role, permissions: allPermissions },
        ]);
      }
      throw new Error(`unexpected request ${path}`);
    };

    const result = await restrictedService(fetchImpl).complete({
      state: flow.state,
      guildId: targetGuild,
      installerDiscordId: installer,
      sessionId: installerSessionId,
      cookieStateHash: flow.stateHash,
    });
    expect(result.created).toBe(true);
    expect(result.tenant).toMatchObject({ guildId: targetGuild, guildOwnerDiscordId: guildOwner });
    expect(await getTenantMember(db, result.tenant.id, guildOwner)).toMatchObject({ role: "TENANT_OWNER" });
    expect(await getTenantMember(db, result.tenant.id, installer)).toBeNull();
    expect(result.missingPermissions).toEqual([]);
    expect(paths).not.toContain("/users/@me/guilds");
    expect(paths).toEqual([
      `/guilds/${targetGuild}`,
      "/users/@me",
      `/guilds/${targetGuild}/members/${bot}`,
      `/guilds/${targetGuild}/roles`,
    ]);
    await expect(
      restrictedService(fetchImpl).complete({
        state: flow.state,
        guildId: targetGuild,
        installerDiscordId: installer,
        sessionId: installerSessionId,
        cookieStateHash: flow.stateHash,
      }),
    ).rejects.toThrow(/state/i);
  });

  it("does not provision a tenant when the bot is absent from the selected guild", async () => {
    const flow = await started();
    const before = await testDb.handle.pool.query<{ count: string }>("SELECT count(*) FROM tenants");
    const result = await restrictedService(async () => response({ message: "unknown guild" }, 404))
      .complete({
        state: flow.state,
        guildId: targetGuild,
        installerDiscordId: installer,
        sessionId: installerSessionId,
        cookieStateHash: flow.stateHash,
      })
      .catch((error: unknown) => error);
    expect(result).toMatchObject({ code: "NOT_FOUND" });
    const after = await testDb.handle.pool.query<{ count: string }>("SELECT count(*) FROM tenants");
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  });
});
