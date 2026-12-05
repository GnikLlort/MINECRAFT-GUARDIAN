import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureTenant, getTenantById, type Database } from "@guardian/database";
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
const guildB = "900000000000000002";
const bot = "900000000000000003";
const role = "900000000000000004";
const logger = createLogger({ service: "install-refresh-test", level: "fatal" });

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});
afterAll(async () => {
  await testDb.stop();
});
beforeEach(async () => {
  await testDb.reset();
});

function service(fetchImpl: typeof fetch): TenantInstallService {
  return new TenantInstallService({
    db,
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
