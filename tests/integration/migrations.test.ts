import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "@guardian/database";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

describe("database migrations", () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });
  afterAll(async () => {
    await db.stop();
  });

  it("creates every required table", async () => {
    const required = [
      "guild_config", "app_settings", "users", "dashboard_sessions", "application_roles", "permission_assignments",
      "member_verification", "verification_attempts", "risk_assessments", "security_events", "quarantine_records",
      "raid_incidents", "lockdown_snapshots", "moderation_cases", "warnings", "punishments", "automod_rules",
      "appeals", "moderation_evidence", "minecraft_servers", "server_checks", "server_incidents",
      "maintenance_windows", "notification_config", "uptime_aggregates", "tickets", "ticket_messages",
      "role_config", "giveaways", "giveaway_entries", "suggestions", "polls", "poll_votes", "events",
      "level_profiles", "economy_accounts", "economy_transactions", "achievements", "starboard_entries",
      "audit_logs", "scheduled_jobs", "backups", "system_health",
      "notification_routes", "channel_setup_operations", "managed_channels",
      "tenants", "tenant_members", "tenant_settings", "tenant_subscriptions",
      "tenant_feature_entitlements", "tenant_audit_logs", "tenant_integrations",
      "plans", "plan_entitlements",
    ];
    const result = await db.handle.pool.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    const actual = new Set(result.rows.map((row) => row.tablename));
    for (const table of required) expect(actual, `missing table ${table}`).toContain(table);
  });

  it("is idempotent when run again", async () => {
    await expect(runMigrations(db.handle.db)).resolves.toBeUndefined();
    const result = await db.handle.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM drizzle.__drizzle_migrations",
    );
    expect(Number(result.rows[0]?.count)).toBe(6);
  });

  it("uses UUID primary keys and text snowflakes", async () => {
    const result = await db.handle.pool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns
       WHERE table_name = 'users' AND column_name = 'discord_id'`,
    );
    expect(result.rows[0]?.data_type).toBe("text");
    const pk = await db.handle.pool.query<{ data_type: string }>(
      `SELECT data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'id'`,
    );
    expect(pk.rows[0]?.data_type).toBe("uuid");
  });

  it("stores timestamps with time zone", async () => {
    const result = await db.handle.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`,
    );
    expect(Number(result.rows[0]?.count)).toBe(0);
  });

  it("rejects non-snowflake Discord IDs", async () => {
    await expect(
      db.handle.pool.query("INSERT INTO users (discord_id) VALUES ('not-a-snowflake')"),
    ).rejects.toThrow(/snowflake/);
    await expect(
      db.handle.pool.query("INSERT INTO users (discord_id) VALUES ('123456789012345678')"),
    ).resolves.toBeDefined();
  });

  it("rejects non-object settings values", async () => {
    await expect(db.handle.pool.query("INSERT INTO app_settings (key, value) VALUES ('x', '[]')")).rejects.toThrow(
      /value_is_object/,
    );
  });
});
