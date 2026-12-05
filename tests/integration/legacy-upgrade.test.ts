import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import { createDatabase, resolveMigrationsFolder, runMigrations } from "@guardian/database";
import { provisionDatabaseRoles } from "../../scripts/security/provision-database-roles.js";

/**
 * Upgrades a database that only has the pre-multi-tenant schema (0000–0003)
 * and proves that 0004 moves the existing guild, its owner, staff roles,
 * settings and tenant-owned rows into the initial tenant without losing data.
 */
const LEGACY_GUILD = "900000000000000123";
const LEGACY_OWNER = "100000000000000123";
const LEGACY_ADMIN = "200000000000000123";
const LEGACY_MOD = "300000000000000123";

let adminUrl: string;
let databaseName: string;
let databaseUrl: string;
let folder: string;

async function makeLegacyMigrationsFolder(): Promise<string> {
  const source = resolveMigrationsFolder();
  const target = await mkdtemp(join(tmpdir(), "guardian-legacy-"));
  const journal = JSON.parse(await readFile(join(source, "meta", "_journal.json"), "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  const kept = journal.entries.filter((entry) => entry.idx <= 3);
  await mkdir(join(target, "meta"), { recursive: true });
  for (const entry of kept) {
    await cp(join(source, `${entry.tag}.sql`), join(target, `${entry.tag}.sql`));
  }
  await writeFile(
    join(target, "meta", "_journal.json"),
    JSON.stringify({ ...journal, entries: kept }, null, 2),
  );
  return target;
}

beforeAll(async () => {
  adminUrl = inject("pgAdminUrl");
  databaseName = `guardian_legacy_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }
  databaseUrl = adminUrl.replace(/\/postgres$/, `/${databaseName}`);
  folder = await makeLegacyMigrationsFolder();

  const legacy = createDatabase({
    connectionString: databaseUrl,
    max: 2,
    applicationName: "guardian-legacy",
  });
  try {
    await runMigrations(legacy.db, folder);
    await legacy.pool.query(
      `INSERT INTO guild_config (guild_id, name) VALUES ($1, 'Legacy Guild') ON CONFLICT DO NOTHING`,
      [LEGACY_GUILD],
    );
    await legacy.pool.query(
      `INSERT INTO app_settings (key, value) VALUES ('community.config', '{"tickets":{"enabled":true}}'::jsonb)
       ON CONFLICT (key) DO NOTHING`,
    );
    await legacy.pool.query(
      `INSERT INTO application_roles (discord_id, role, assigned_by) VALUES ($1, 'OWNER', 'system'), ($2, 'ADMINISTRATOR', 'system'), ($3, 'MODERATOR', 'system')`,
      [LEGACY_OWNER, LEGACY_ADMIN, LEGACY_MOD],
    );
    await legacy.pool.query(
      `INSERT INTO moderation_cases (guild_id, target_discord_id, moderator_discord_id, action, reason)
       VALUES ($1, $2, $3, 'warn', 'legacy case')`,
      [LEGACY_GUILD, LEGACY_ADMIN, LEGACY_MOD],
    );
    await legacy.pool.query(
      `INSERT INTO minecraft_servers (name, edition, address, port, created_by)
       VALUES ('Legacy SMP', 'java', 'mc.example.com', 25565, $1)`,
      [LEGACY_OWNER],
    );
  } finally {
    await legacy.close();
  }

  // Prepare restricted roles and pgcrypto before the guarded migrations. The
  // administrator remains responsible for provisioning; migrations themselves
  // never create extension objects using the app login.
  await provisionDatabaseRoles({
    adminUrl: databaseUrl,
    passwords: {
      migrator: "guardian_migrator_test_only",
      app: "guardian_app_test_only",
      auth: "guardian_auth_test_only",
      bot: "guardian_bot_test_only",
      worker: "guardian_worker_test_only",
    },
    signingKey: Buffer.from("integration-test-tenant-context-key-is-32-bytes-minimum"),
    signingKeyId: "current",
    ownerDiscordId: LEGACY_OWNER,
  });

  // The real upgrade.
  const upgraded = createDatabase({
    connectionString: databaseUrl,
    max: 4,
    applicationName: "guardian-upgrade",
    sessionRole: "guardian_schema_owner",
  });
  try {
    await runMigrations(upgraded.db);
    await upgraded.close();
  } catch (error) {
    await upgraded.close();
    throw error;
  }
});

afterAll(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
});

describe("legacy single-guild upgrade", () => {
  it("creates the initial tenant from guild_config and keeps the data", async () => {
    const handle = createDatabase({
      connectionString: databaseUrl,
      max: 2,
      applicationName: "guardian-assert",
    });
    try {
      const tenants = await handle.pool.query<{ id: string; guild_id: string; name: string; status: string }>(
        "SELECT id, guild_id, name, status FROM tenants",
      );
      expect(tenants.rows).toHaveLength(1);
      const tenant = tenants.rows[0];
      expect(tenant?.guild_id).toBe(LEGACY_GUILD);
      expect(tenant?.name).toBe("Legacy Guild");
      expect(tenant?.status).toBe("active");

      const cases = await handle.pool.query<{ tenant_id: string; reason: string }>(
        "SELECT tenant_id, reason FROM moderation_cases",
      );
      expect(cases.rows).toHaveLength(1);
      expect(cases.rows[0]?.tenant_id).toBe(tenant?.id);
      expect(cases.rows[0]?.reason).toBe("legacy case");

      const servers = await handle.pool.query<{ tenant_id: string; name: string }>(
        "SELECT tenant_id, name FROM minecraft_servers",
      );
      expect(servers.rows).toHaveLength(1);
      expect(servers.rows[0]?.tenant_id).toBe(tenant?.id);

      // Every tenant_id column is NOT NULL after the migration.
      const nullable = await handle.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.columns
         WHERE table_schema = 'public' AND column_name = 'tenant_id' AND is_nullable = 'YES'
           AND table_name NOT IN ('dashboard_sessions','audit_logs','scheduled_jobs','destructive_action_approvals','notification_deliveries','application_roles','permission_assignments')
         ORDER BY table_name`,
      );
      expect(nullable.rows).toEqual([]);

      const members = await handle.pool.query<{ discord_id: string; role: string }>(
        "SELECT discord_id, role FROM tenant_members ORDER BY role",
      );
      expect(members.rows).toEqual(
        expect.arrayContaining([
          { discord_id: LEGACY_OWNER, role: "TENANT_OWNER" },
          { discord_id: LEGACY_ADMIN, role: "TENANT_ADMIN" },
          { discord_id: LEGACY_MOD, role: "TENANT_MODERATOR" },
        ]),
      );

      const settings = await handle.pool.query<{ key: string; value: unknown }>(
        "SELECT key, value FROM tenant_settings",
      );
      expect(settings.rows.map((row) => row.key)).toContain("community.config");
      const legacySettings = await handle.pool.query("SELECT count(*)::int AS n FROM app_settings");
      expect(legacySettings.rows[0].n).toBe(0);

      const subscription = await handle.pool.query<{ status: string; code: string }>(
        `SELECT s.status, p.code FROM tenant_subscriptions s JOIN plans p ON p.id = s.plan_id
         WHERE s.tenant_id = $1`,
        [tenant?.id],
      );
      expect(subscription.rows).toEqual([{ status: "active", code: "free" }]);

      const rls = await handle.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND policyname = 'guardian_authenticated_tenant'",
      );
      expect(rls.rows[0]?.n).toBeGreaterThan(40);
    } finally {
      await handle.close();
    }
  });
});
