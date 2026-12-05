import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  SettingsRepository,
  TenantContextError,
  TenantScopeMismatchError,
  createTicket,
  currentGuildId,
  currentTenantId,
  ensureTenant,
  isPlatformScope,
  listTickets,
  runWithPlatformScope,
  runWithTenant,
  tickets,
  upsertTenantMember,
  type Database,
} from "@guardian/database";
import { AuthorizationService } from "@guardian/permissions";
import { SlidingWindowRateLimiter } from "@guardian/shared";
import {
  TEST_OWNER_DISCORD_ID,
  TEST_TENANT_GUILD_ID,
  TEST_TENANT_ID,
  createTestDatabase,
  type TestDatabase,
} from "../helpers/postgres.js";

const MEMBER = "500000000000000005";
const OTHER_GUILD = "900000000000000002";
/** Non-owner role used to prove that RLS applies to connections that are not the table owner. */
const PROBE_ROLE = `rls_probe_${randomUUID().replace(/-/g, "").slice(0, 12)}`;

let testDb: TestDatabase;
let db: Database;
let otherTenantId: string;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  // The probe role only ever holds privileges in this database.
  await testDb.handle.pool.query(`DROP OWNED BY ${PROBE_ROLE}`).catch(() => undefined);
  await testDb.handle.pool.query(`DROP ROLE IF EXISTS ${PROBE_ROLE}`).catch(() => undefined);
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  const other = await ensureTenant(db, {
    guildId: OTHER_GUILD,
    name: "Second guild",
    guildOwnerDiscordId: MEMBER,
  });
  otherTenantId = other.tenant.id;
});

describe("tenant scope", () => {
  it("binds a missing guild in nested tenant work and rejects a mismatched guild", async () => {
    await runWithTenant(TEST_TENANT_ID, async () => {
      expect(currentGuildId()).toBeNull();
      await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, async () => {
        await Promise.resolve();
        expect(currentGuildId()).toBe(TEST_TENANT_GUILD_ID);
        expect(() => runWithTenant({ tenantId: TEST_TENANT_ID, guildId: OTHER_GUILD }, () => null)).toThrow();
      });
      expect(currentGuildId()).toBeNull();
    });
  });

  it("fails closed when a tenant-owned query runs without a scope", async () => {
    expect(currentTenantId()).toBeNull();
    await expect(listTickets(db, { page: 1, pageSize: 10 })).rejects.toBeInstanceOf(TenantContextError);
    await expect(
      createTicket(db, {
        guildId: TEST_TENANT_GUILD_ID,
        type: "general",
        ownerDiscordId: MEMBER,
        subject: "x",
      }),
    ).rejects.toBeInstanceOf(TenantContextError);
  });

  it("exposes the guild of the active tenant", async () => {
    expect(
      await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, () =>
        currentGuildId(),
      ),
    ).toBe(TEST_TENANT_GUILD_ID);
    expect(
      await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, () => currentGuildId()),
    ).toBe(OTHER_GUILD);
  });

  it("refuses to open another tenant's scope inside an active one", () => {
    expect(() => runWithTenant(TEST_TENANT_ID, () => runWithTenant(otherTenantId, () => null))).toThrow(
      TenantScopeMismatchError,
    );
  });

  it("keeps tickets of two tenants apart", async () => {
    await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, async () => {
      await createTicket(db, {
        guildId: TEST_TENANT_GUILD_ID,
        type: "general",
        ownerDiscordId: MEMBER,
        subject: "mine",
      });
    });
    await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, async () => {
      await createTicket(db, {
        guildId: OTHER_GUILD,
        type: "general",
        ownerDiscordId: MEMBER,
        subject: "theirs",
      });
    });

    const mine = await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, () =>
      listTickets(db, { page: 1, pageSize: 10 }),
    );
    const theirs = await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, () =>
      listTickets(db, { page: 1, pageSize: 10 }),
    );

    expect(mine.items.map((ticket) => ticket.subject)).toEqual(["mine"]);
    expect(theirs.items.map((ticket) => ticket.subject)).toEqual(["theirs"]);
    // Both tenants number their tickets independently.
    expect(mine.items[0]?.number).toBe(1);
    expect(theirs.items[0]?.number).toBe(1);
  });

  it("keeps settings of two tenants apart", async () => {
    const schema = z.object({ economy: z.object({ enabled: z.boolean() }) });
    const settings = new SettingsRepository(db, 0);
    await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, () =>
      settings.set("community.config", { economy: { enabled: false } }, schema, "test"),
    );
    const mine = await runWithTenant(TEST_TENANT_ID, () => settings.get("community.config", schema, null));
    const theirs = await runWithTenant(otherTenantId, () => settings.get("community.config", schema, null));
    expect(mine).toEqual({ economy: { enabled: false } });
    expect(theirs).toBeNull();
  });

  it("makes the platform scope explicit and tenant-free", async () => {
    expect(
      await runWithPlatformScope(async () => ({ platform: isPlatformScope(), tenant: currentTenantId() })),
    ).toEqual({ platform: true, tenant: null });
    // A tenant scope still wins over an enclosing caller's platform scope check.
    expect(
      await runWithTenant(TEST_TENANT_ID, async () => ({
        platform: isPlatformScope(),
        tenant: currentTenantId(),
      })),
    ).toEqual({ platform: false, tenant: TEST_TENANT_ID });
  });

  it("rate limits per key, so one tenant cannot exhaust another's budget", () => {
    const limiter = new SlidingWindowRateLimiter(60_000, 2);
    expect(limiter.consume(`tenant-a:${MEMBER}`).allowed).toBe(true);
    expect(limiter.consume(`tenant-a:${MEMBER}`).allowed).toBe(true);
    expect(limiter.consume(`tenant-a:${MEMBER}`).allowed).toBe(false);
    expect(limiter.consume(`tenant-b:${MEMBER}`).allowed).toBe(true);
  });
});

describe("row level security", () => {
  it("hides other tenants' rows from a non-owner connection", async () => {
    await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, async () => {
      await createTicket(db, {
        guildId: TEST_TENANT_GUILD_ID,
        type: "general",
        ownerDiscordId: MEMBER,
        subject: "mine",
      });
    });
    await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, async () => {
      await createTicket(db, {
        guildId: OTHER_GUILD,
        type: "general",
        ownerDiscordId: MEMBER,
        subject: "theirs",
      });
    });

    await testDb.handle.pool.query(`CREATE ROLE ${PROBE_ROLE} NOLOGIN`);
    await testDb.handle.pool.query(`GRANT USAGE ON SCHEMA public TO ${PROBE_ROLE}`);
    await testDb.handle.pool.query(`GRANT SELECT, INSERT ON tickets TO ${PROBE_ROLE}`);

    const client = await testDb.handle.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SET LOCAL ROLE ${PROBE_ROLE}`);

      // No tenant and no platform flag: nothing is visible.
      const blind = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM tickets");
      expect(blind.rows[0]?.n).toBe(0);

      await client.query("SELECT set_config('app.tenant_id', $1, true)", [TEST_TENANT_ID]);
      const scoped = await client.query<{ subject: string }>("SELECT subject FROM tickets ORDER BY number");
      expect(scoped.rows.map((row) => row.subject)).toEqual(["mine"]);

      // The policy's WITH CHECK refuses a row for another tenant.
      await client.query("SAVEPOINT probe");
      await expect(
        client.query(
          `INSERT INTO tickets (tenant_id, guild_id, type, owner_discord_id, subject)
           VALUES ($1, $2, 'general', $3, 'smuggled')`,
          [otherTenantId, OTHER_GUILD, MEMBER],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query("ROLLBACK TO SAVEPOINT probe");

      await client.query("SELECT set_config('app.tenant_id', '', true)");
      await client.query("SELECT set_config('app.platform', 'on', true)");
      const platform = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM tickets");
      expect(platform.rows[0]?.n).toBe(2);

      await client.query("ROLLBACK");
    } catch (error) {
      // A failed statement aborts the transaction; always release a clean connection.
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
});

describe("tenant rows", () => {
  it("stores one row per Discord guild and never duplicates it", async () => {
    const again = await ensureTenant(db, {
      guildId: OTHER_GUILD,
      name: "Renamed",
      guildOwnerDiscordId: MEMBER,
    });
    expect(again.created).toBe(false);
    const rows = await db.select().from(tickets).where(eq(tickets.tenantId, otherTenantId));
    expect(rows).toHaveLength(0);
  });
});

describe("platform owner boundary", () => {
  const authz = () => new AuthorizationService(db, TEST_OWNER_DISCORD_ID, { cacheTtlMs: 0 });

  it("is a super-admin outside a tenant (legacy mode) and nowhere else", async () => {
    const service = authz();
    // No tenant scope: the historical single-server behaviour.
    expect(await service.authorize(TEST_OWNER_DISCORD_ID, "moderation.ban")).toBe(true);
    // Inside the tenant they own, the role grants everything.
    expect(
      await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, () =>
        service.authorize(TEST_OWNER_DISCORD_ID, "moderation.ban"),
      ),
    ).toBe(true);
    // Inside a tenant they do not own, they hold nothing.
    expect(
      await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, async () => ({
        ban: await service.authorize(TEST_OWNER_DISCORD_ID, "moderation.ban"),
        permissions: await service.getEffectivePermissions(TEST_OWNER_DISCORD_ID),
        owner: await service.isTenantOwner(TEST_OWNER_DISCORD_ID),
      })),
    ).toEqual({ ban: false, permissions: [], owner: false });
  });

  it("gets exactly the permissions of a membership they are given", async () => {
    await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, () =>
      upsertTenantMember(db, {
        tenantId: otherTenantId,
        discordId: TEST_OWNER_DISCORD_ID,
        role: "TENANT_VIEWER",
        grantedBy: MEMBER,
      }),
    );
    const service = authz();
    const access = await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, async () => ({
      view: await service.authorize(TEST_OWNER_DISCORD_ID, "analytics.view"),
      ban: await service.authorize(TEST_OWNER_DISCORD_ID, "moderation.ban"),
      owner: await service.isTenantOwner(TEST_OWNER_DISCORD_ID),
    }));
    expect(access).toEqual({ view: true, ban: false, owner: false });
  });

  it("cannot manage a higher-ranked member of someone else's tenant", async () => {
    await runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, async () => {
      await upsertTenantMember(db, {
        tenantId: otherTenantId,
        discordId: TEST_OWNER_DISCORD_ID,
        role: "TENANT_VIEWER",
        grantedBy: MEMBER,
      });
      await upsertTenantMember(db, {
        tenantId: otherTenantId,
        discordId: "300000000000000003",
        role: "TENANT_ADMIN",
        grantedBy: MEMBER,
      });
    });
    await expect(
      runWithTenant({ tenantId: otherTenantId, guildId: OTHER_GUILD }, () =>
        authz().assertCanManageTarget(TEST_OWNER_DISCORD_ID, "300000000000000003"),
      ),
    ).rejects.toThrow(/equal or higher role/);
  });
});
