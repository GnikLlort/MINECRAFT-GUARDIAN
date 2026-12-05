import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { inject } from "vitest";
import {
  createDatabase,
  invalidateSingleTenantCache,
  invalidateTenantScopeCache,
  type DatabaseHandle,
} from "@guardian/database";

export interface TestDatabase {
  name: string;
  url: string;
  handle: DatabaseHandle;
  /** Removes every row from the public schema and restarts sequences. */
  reset(): Promise<void>;
  /** Drops the database. Call from `afterAll`. */
  stop(): Promise<void>;
}

const TEMPLATE_DB = "guardian_template";

/**
 * The compatibility tenant every integration test starts from.
 *
 * The single-guild application had no tenant row; production upgrades create
 * one from `guild_config`. Tests get the same shape, and tenant_id columns
 * default to it so the hundreds of raw fixture INSERTs keep working. Tests
 * that exercise multiple tenants create their own rows and scopes.
 */
export const TEST_TENANT_ID = "00000000-0000-4000-8000-000000000001";
export const TEST_TENANT_GUILD_ID = "900000000000000001";
/**
 * The platform-owner identity every integration test uses. The compatibility
 * tenant has a TENANT_OWNER membership for it, mirroring what migration 0004
 * creates for a legacy installation (the platform owner is not implicitly a
 * tenant owner).
 */
export const TEST_OWNER_DISCORD_ID = "100000000000000001";

async function seedCompatibilityTenant(pool: DatabaseHandle["pool"]): Promise<void> {
  await pool.query(
    `INSERT INTO tenants (id, guild_id, name, status, bot_installed, created_by)
     VALUES ($1, $2, 'Test Guild', 'active', true, 'system:test')
     ON CONFLICT (id) DO NOTHING`,
    [TEST_TENANT_ID, TEST_TENANT_GUILD_ID],
  );
  await pool.query(
    `INSERT INTO plans (code, name, description, is_public, self_service, sort_order, created_by)
     VALUES ('free', 'Test Free', 'Permissive plan for integration tests', true, true, 10, 'system:test')
     ON CONFLICT (code) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO plan_entitlements (plan_id, feature, enabled, limit_value)
     SELECT p.id, f.feature, true, NULL FROM plans p
     CROSS JOIN (VALUES
       ('moderation.basic'), ('moderation.advanced'), ('moderation.automod'),
       ('security.anti_raid'), ('security.anti_raid_advanced'), ('security.verification'),
       ('minecraft.monitoring'), ('minecraft.servers'), ('minecraft.history_days'),
       ('notifications.advanced'), ('community.basic'), ('community.advanced'),
       ('tickets.support'), ('analytics.advanced'), ('automation'),
       ('support.priority'), ('branding.custom')
     ) AS f(feature)
     WHERE p.code = 'free'
     ON CONFLICT (plan_id, feature) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO tenant_members (tenant_id, discord_id, role, source, granted_by, reason, verified_at)
     VALUES ($1, $2, 'TENANT_OWNER', 'migration', 'system:test', 'Test tenant owner', now())
     ON CONFLICT DO NOTHING`,
    [TEST_TENANT_ID, TEST_OWNER_DISCORD_ID],
  );
  await pool.query(
    `INSERT INTO tenant_subscriptions (tenant_id, plan_id, status, source, created_by)
     SELECT $1, p.id, 'active', 'default', 'system:test' FROM plans p WHERE p.code = 'free'
       AND NOT EXISTS (
         SELECT 1 FROM tenant_subscriptions s
         WHERE s.tenant_id = $1 AND s.status IN ('trialing','active','past_due')
       )`,
    [TEST_TENANT_ID],
  );
}

/**
 * Creates an isolated database from the migrated template and returns a
 * pool-backed handle for it.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = inject("pgAdminUrl");
  const name = `guardian_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`);
    await admin.query(`GRANT CREATE ON DATABASE ${name} TO guardian_schema_owner`);
  } finally {
    await admin.end();
  }
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const handle = createDatabase({ connectionString: url, max: 8, applicationName: "guardian-test" });
  // Raw fixture INSERTs predate multi-tenancy. Defaulting tenant_id to the
  // compatibility tenant keeps them readable, and an explicit value always
  // wins, so multi-tenant tests are unaffected.
  await handle.pool.query(`
    DO $$
    DECLARE t text;
    BEGIN
      FOR t IN
        SELECT table_name FROM information_schema.columns
        WHERE table_schema = 'public' AND column_name = 'tenant_id' AND is_nullable = 'NO'
      LOOP
        EXECUTE format('ALTER TABLE public.%I ALTER COLUMN tenant_id SET DEFAULT %L', t, '${TEST_TENANT_ID}');
      END LOOP;
    END $$;
  `);
  await seedCompatibilityTenant(handle.pool);
  return {
    name,
    url,
    handle,
    async reset(): Promise<void> {
      await handle.pool.query(`
        DO $$
        DECLARE
          statements CURSOR FOR
            SELECT tablename FROM pg_tables
            WHERE schemaname = 'public' AND tablename <> '__drizzle_migrations';
        BEGIN
          FOR stmt IN statements LOOP
            EXECUTE 'TRUNCATE TABLE public.' || quote_ident(stmt.tablename) || ' RESTART IDENTITY CASCADE';
          END LOOP;
        END $$;
      `);
      await seedCompatibilityTenant(handle.pool);
      invalidateTenantScopeCache();
      invalidateSingleTenantCache();
    },
    async stop(): Promise<void> {
      await handle.close();
      const dropper = new Client({ connectionString: adminUrl });
      await dropper.connect();
      try {
        await dropper.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}
