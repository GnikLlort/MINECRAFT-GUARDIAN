import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, inject } from "vitest";
import {
  backupFileName,
  createBackup,
  isRestoreOrderValid,
  listBackupFiles,
  planRestore,
  pruneBackups,
  readCatalog,
  readManifest,
  restoreBackup,
  topologicalOrder,
  verifyBackupFile,
} from "@guardian/backup";
import type { TestDatabase } from "../helpers/postgres.js";
import { createTestDatabase, TEST_TENANT_GUILD_ID, TEST_TENANT_ID } from "../helpers/postgres.js";

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);
const GUILD = "900000000000000001";
const OWNER = "100000000000000001";
const MEMBER = "200000000000000002";

/** Tables seeded by `seed`, used for the row-by-row comparison. */
const SEEDED_TABLES = [
  "app_settings",
  "users",
  "moderation_cases",
  "warnings",
  "economy_accounts",
  "economy_transactions",
  "tickets",
  "ticket_messages",
  "minecraft_servers",
  "uptime_aggregates",
  "notification_deliveries",
];

let testDb: TestDatabase;
let directory: string;

beforeAll(async () => {
  testDb = await createTestDatabase();
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  directory = await mkdtemp(join(tmpdir(), "guardian-backup-"));
});

async function seed(pool: Pool): Promise<void> {
  await pool.query(
    `INSERT INTO app_settings (key, value, version, updated_by, created_at, updated_at)
     VALUES ('test.json', $1::jsonb, 3, 'console', '2026-01-02T03:04:05.678Z', '2026-02-03T04:05:06.789Z'),
            ('test.empty', '{}'::jsonb, 1, NULL, '2026-01-02T03:04:05Z', '2026-01-02T03:04:05Z')`,
    [
      JSON.stringify({
        nested: { list: [1, 2, 3], null: null, unicode: "héllo 🎮", quote: 'a "b" \\ c\nnewline' },
        flag: true,
      }),
    ],
  );
  await pool.query(
    `INSERT INTO audit_logs (id, actor_id, actor_type, action, target_type, target_id, result, metadata, ip_address, user_agent, created_at)
     VALUES ('11111111-1111-4111-8111-111111111111', 'console', 'console', 'seed', 'test', '1', 'success', '{"n":1.5}'::jsonb, '127.0.0.1', 'agent/1.0', '2026-01-02T03:04:05.678Z')`,
  );
  await pool.query(
    `INSERT INTO users (id, discord_id, username, global_name, is_bot, first_seen_at, last_seen_at, last_login_at, deleted_at)
     VALUES ('22222222-2222-4222-8222-222222222222', $1, 'owner', 'The Owner', false, '2025-01-01T00:00:00Z', '2026-01-01T00:00:00Z', NULL, NULL),
            ('33333333-3333-4333-8333-333333333333', $2, 'member', NULL, true, '2025-06-01T12:30:00.123Z', NULL, NULL, '2026-03-01T00:00:00Z')`,
    [OWNER, MEMBER],
  );
  await pool.query(
    `INSERT INTO moderation_cases (id, case_number, guild_id, target_discord_id, moderator_discord_id, action, reason, duration_seconds, expires_at, source, evidence, related_warning_ids, appeal_status, metadata, created_at)
     VALUES ('44444444-4444-4444-8444-444444444444', 1, $1, $2, $3, 'warn', 'first', NULL, NULL, 'manual', $4::jsonb, '[]'::jsonb, 'none', '{"k":"v"}'::jsonb, '2026-01-05T00:00:00Z'),
            ('55555555-5555-4555-8555-555555555555', 2, $1, $2, $3, 'timeout', 'second', 3600, '2026-01-05T01:00:00Z', 'automod', '{}'::jsonb, '[]'::jsonb, 'pending', '{}'::jsonb, '2026-01-05T00:00:01Z')`,
    [
      GUILD,
      MEMBER,
      OWNER,
      JSON.stringify({
        channelId: "1",
        messageExcerpt: 'quote " and \\ backslash',
        attachments: [{ name: "a.png", url: "https://x/y" }],
      }),
    ],
  );
  await pool.query(
    `INSERT INTO warnings (id, case_id, target_discord_id, moderator_discord_id, reason, severity, points, active, expires_at, created_at)
     VALUES ('66666666-6666-4666-8666-666666666666', '44444444-4444-4444-8444-444444444444', $1, $2, 'first', 'moderate', 2, true, '2026-07-01T00:00:00Z', '2026-01-05T00:00:00Z')`,
    [MEMBER, OWNER],
  );
  await pool.query(
    `INSERT INTO economy_accounts (id, discord_id, balance, lifetime_earned, lifetime_spent, last_daily_at, last_weekly_at)
     VALUES ('77777777-7777-4777-8777-777777777777', $1, 123456789012, 500000000000, 7, '2026-01-01T00:00:00Z', NULL)`,
    [MEMBER],
  );
  await pool.query(
    `INSERT INTO economy_transactions (id, account_id, discord_id, type, amount, balance_after, counterparty_discord_id, reference_type, reference_id, idempotency_key, reason, created_by, created_at)
     VALUES ('88888888-8888-4888-8888-888888888888', '77777777-7777-4777-8777-777777777777', $1, 'transfer_in', 123456789012, 123456789012, $2, NULL, NULL, 'seed:1', NULL, $2, '2026-01-01T00:00:00Z')`,
    [MEMBER, OWNER],
  );
  await pool.query(
    `INSERT INTO tickets (id, number, guild_id, type, status, channel_id, owner_discord_id, claimed_by, staff_discord_ids, subject, transcript, last_activity_at)
     VALUES ('99999999-9999-4999-8999-999999999999', 1, $1, 'general', 'open', '910000000000000002', $2, $3, $4::jsonb, 'Help me', NULL, '2026-01-06T00:00:00Z'),
            ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 2, $1, 'player_report', 'closed', '910000000000000003', $2, NULL, '[]'::jsonb, 'Report', 'transcript text', '2026-01-07T00:00:00Z')`,
    [GUILD, MEMBER, OWNER, JSON.stringify([OWNER])],
  );
  await pool.query(
    `INSERT INTO ticket_messages (id, ticket_id, discord_message_id, author_discord_id, author_is_staff, is_system, content, attachments, created_at)
     VALUES ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '99999999-9999-4999-8999-999999999999', '920000000000000001', $1, false, false, $2, '[]'::jsonb, '2026-01-06T00:00:01Z')`,
    [MEMBER, "line one\nline two\t'tab' \"quoted\" \\ 🎮"],
  );
  await pool.query(
    `INSERT INTO minecraft_servers (id, name, edition, address, port, transport, status, created_by, last_check_at, last_motd)
     VALUES ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Survival', 'java', 'play.example.com', 25565, 'tcp', 'online', $1, '2026-01-08T00:00:00Z', 'A §aServer')`,
    [OWNER],
  );
  await pool.query(
    `INSERT INTO uptime_aggregates (id, server_id, granularity, bucket_start, total_checks, successful_checks, uptime_percent, avg_latency_ms, downtime_seconds)
     VALUES ('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'daily', '2026-01-08T00:00:00Z', 1440, 1439, 99.93, 42, 60)`,
  );
  await pool.query(
    `INSERT INTO notification_deliveries (id, dedupe_key, kind, channel_id, payload, status, attempts, created_at)
     VALUES ('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'seed:1', 'minecraft.offline', '910000000000000002', $1::jsonb, 'pending', 1, '2026-01-09T00:00:00Z')`,
    [JSON.stringify({ embeds: [{ title: "Offline", fields: [{ name: "n", value: "v" }] }] })],
  );
}

async function rows(pool: Pool, table: string): Promise<string[]> {
  const result = await pool.query<{ row: string }>(
    `SELECT row_to_json(t)::text AS row FROM public.${table} t`,
  );
  return result.rows.map((row) => row.row).sort();
}

interface ExtraDatabase {
  pool: Pool;
  drop(): Promise<void>;
}

async function createExtraDatabase(): Promise<ExtraDatabase> {
  const adminUrl = inject("pgAdminUrl");
  const name = `guardian_restore_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE guardian_template`);
  } finally {
    await admin.end();
  }
  const pool = new Pool({ connectionString: adminUrl.replace(/\/postgres$/, `/${name}`), max: 4 });
  return {
    pool,
    async drop() {
      await pool.end();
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

async function makeBackup() {
  await seed(testDb.handle.pool);
  return createBackup(testDb.handle.pool, { key: KEY, directory, now: new Date("2026-12-03T21:45:00Z") });
}

describe("createBackup", () => {
  it("writes a verified file covering every public table", async () => {
    const result = await makeBackup();
    expect(result.fileName).toBe("guardian-20261203T214500Z.mgbak");
    expect(result.file).toBe(join(directory, result.fileName));
    expect(result.sizeBytes).toBeGreaterThan(0);
    expect(result.manifest.createdAt).toBe("2026-12-03T21:45:00.000Z");
    expect(result.manifest.tables).toHaveLength(67);
    expect(result.totalRows).toBeGreaterThanOrEqual(SEEDED_TABLES.length);

    const report = await verifyBackupFile(result.file, KEY);
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.rowsVerified).toBe(result.totalRows);
    expect(report.footer?.totalRows).toBe(result.totalRows);
    for (const table of SEEDED_TABLES) {
      expect(report.footer?.tables.find((entry) => entry.name === table)?.rowCount).toBeGreaterThan(0);
    }

    const { manifest, sizeBytes } = await readManifest(result.file, KEY);
    expect(manifest).toEqual(result.manifest);
    expect(sizeBytes).toBe(result.sizeBytes);
    expect((await listBackupFiles(directory)).map((info) => info.fileName)).toEqual([result.fileName]);
    // The payload must not be readable without the key.
    const raw = await readFile(result.file);
    expect(raw.includes(Buffer.from("play.example.com"))).toBe(false);
    expect(raw.includes(Buffer.from("MGBK1"))).toBe(true);
  });

  it("orders tables so that referenced tables are restored first", async () => {
    const result = await makeBackup();
    const catalog = await readCatalog(testDb.handle.pool);
    const order = result.manifest.tables.map((table) => table.name);
    expect(isRestoreOrderValid(order, catalog.foreignKeys)).toBe(true);
    expect(order.indexOf("moderation_cases")).toBeLessThan(order.indexOf("warnings"));
    expect(order.indexOf("tickets")).toBeLessThan(order.indexOf("ticket_messages"));
    expect(order.indexOf("economy_accounts")).toBeLessThan(order.indexOf("economy_transactions"));
  });

  it("rejects invalid file names", async () => {
    await expect(
      createBackup(testDb.handle.pool, { key: KEY, directory, fileName: "../escape.mgbak" }),
    ).rejects.toThrow("Invalid backup file name");
    await expect(
      createBackup(testDb.handle.pool, { key: KEY, directory, fileName: "dump.sql" }),
    ).rejects.toThrow("Invalid backup file name");
    expect(backupFileName(new Date("2026-01-02T03:04:05.678Z"))).toBe("guardian-20260102T030405Z.mgbak");
  });
});

describe("verifyBackupFile", () => {
  it("fails with the wrong key", async () => {
    const result = await makeBackup();
    const report = await verifyBackupFile(result.file, OTHER_KEY);
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("encryption key is wrong");
  });

  it("fails when a byte is changed", async () => {
    const result = await makeBackup();
    const raw = await readFile(result.file);
    raw[raw.length - 20] = (raw[raw.length - 20] ?? 0) ^ 0xff;
    await writeFile(result.file, raw);
    const report = await verifyBackupFile(result.file, KEY);
    expect(report.ok).toBe(false);
    expect(report.errors.length).toBeGreaterThan(0);
  });

  it("fails when the file is truncated", async () => {
    const result = await makeBackup();
    await truncate(result.file, result.sizeBytes - 10);
    const report = await verifyBackupFile(result.file, KEY);
    expect(report.ok).toBe(false);
    expect(report.errors.join(" ")).toContain("truncated");
  });

  it("fails on a file that is not a backup", async () => {
    const file = join(directory, "notes.mgbak");
    await writeFile(file, "just some text that is long enough to have a header");
    const report = await verifyBackupFile(file, KEY);
    expect(report.ok).toBe(false);
    expect(report.errors).toEqual(["Not a Guardian backup file"]);
  });
});

describe("restoreBackup", () => {
  it("replaces the target database with the backup", async () => {
    const backup = await makeBackup();
    const target = await createExtraDatabase();
    try {
      // Data that must disappear.
      await target.pool.query(
        `INSERT INTO users (discord_id, username) VALUES ('300000000000000003', 'ghost'),
                                                              ('400000000000000004', 'ghost2')`,
      );
      await target.pool.query(
        `INSERT INTO tenants (id, guild_id, name, status, bot_installed)
         VALUES ($1, $2, 'Ghost Guild', 'active', true) ON CONFLICT DO NOTHING`,
        [TEST_TENANT_ID, TEST_TENANT_GUILD_ID],
      );
      await target.pool.query(
        `INSERT INTO tickets (number, tenant_id, guild_id, type, owner_discord_id, subject)
         VALUES (1, $1, $2, 'general', '300000000000000003', 'old')`,
        [TEST_TENANT_ID, GUILD],
      );

      const report = await restoreBackup(target.pool, { file: backup.file, key: KEY, confirm: true });
      expect(report.rowsRestored).toBe(backup.totalRows);
      expect(report.problems).toEqual([]);

      for (const table of SEEDED_TABLES) {
        expect(await rows(target.pool, table)).toEqual(await rows(testDb.handle.pool, table));
      }
      const users = await target.pool.query<{ username: string | null }>(
        "SELECT username FROM users ORDER BY username",
      );
      expect(users.rows.map((row) => row.username)).toEqual(["member", "owner"]);

      // The audit log keeps the source entries plus one record of the restore.
      const audit = await target.pool.query<{ action: string; actor_type: string }>(
        "SELECT action, actor_type FROM audit_logs ORDER BY action",
      );
      expect(audit.rows).toEqual([
        { action: "backup.restored", actor_type: "console" },
        { action: "seed", actor_type: "console" },
      ]);

      // Sequences continue after the restored rows.
      const next = await target.pool.query<{ number: string }>(
        `INSERT INTO tickets (tenant_id, guild_id, type, owner_discord_id, subject) VALUES ($1, $2, 'general', $3, 'new') RETURNING number`,
        [TEST_TENANT_ID, GUILD, MEMBER],
      );
      expect(Number(next.rows[0]?.number)).toBe(3);
      const nextCase = await target.pool.query<{ case_number: string }>(
        `INSERT INTO moderation_cases (tenant_id, guild_id, target_discord_id, moderator_discord_id, action, reason)
         VALUES ($1, $2, $3, $4, 'note', 'after restore') RETURNING case_number`,
        [TEST_TENANT_ID, GUILD, MEMBER, OWNER],
      );
      expect(Number(nextCase.rows[0]?.case_number)).toBe(3);
    } finally {
      await target.drop();
    }
  });

  it("refuses to run without confirmation and leaves the database untouched", async () => {
    const backup = await makeBackup();
    const target = await createExtraDatabase();
    try {
      await target.pool.query(
        `INSERT INTO users (discord_id, username) VALUES ('300000000000000003', 'ghost')`,
      );
      await expect(
        restoreBackup(target.pool, { file: backup.file, key: KEY, confirm: false }),
      ).rejects.toThrow("pass confirm to proceed");
      expect((await rows(target.pool, "users")).length).toBe(1);
    } finally {
      await target.drop();
    }
  });

  it("refuses a backup that does not match the live schema", async () => {
    const backup = await makeBackup();
    const target = await createExtraDatabase();
    try {
      await target.pool.query("ALTER TABLE users ADD COLUMN nickname text");
      const plan = await planRestore(target.pool, backup.file, KEY);
      expect(plan.problems).toEqual(['column "users.nickname" is missing from the backup']);
      expect(plan.totalRows).toBe(backup.totalRows);
      await expect(
        restoreBackup(target.pool, { file: backup.file, key: KEY, confirm: true }),
      ).rejects.toThrow("does not match the current database schema");
      expect((await rows(target.pool, "users")).length).toBe(0);
    } finally {
      await target.drop();
    }
  });

  it("refuses a damaged file", async () => {
    const backup = await makeBackup();
    const target = await createExtraDatabase();
    try {
      await truncate(backup.file, backup.sizeBytes - 10);
      await expect(
        restoreBackup(target.pool, { file: backup.file, key: KEY, confirm: true }),
      ).rejects.toThrow("did not pass verification");
    } finally {
      await target.drop();
    }
  });
});

describe("pruneBackups", () => {
  it("deletes expired backups and stale partial files", async () => {
    const now = new Date("2026-12-03T00:00:00Z");
    const old = join(directory, "guardian-20261101T000000Z.mgbak");
    const fresh = join(directory, "guardian-20261202T000000Z.mgbak");
    const partial = join(directory, "guardian-20261101T000000Z.mgbak.partial");
    await writeFile(old, "old");
    await writeFile(fresh, "fresh");
    await writeFile(partial, "partial");
    const { utimes } = await import("node:fs/promises");
    await utimes(old, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    await utimes(partial, new Date("2026-11-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
    await utimes(fresh, new Date("2026-12-02T00:00:00Z"), new Date("2026-12-02T00:00:00Z"));

    const result = await pruneBackups(directory, { retentionDays: 30, now });
    expect(result.deleted.sort()).toEqual([
      "guardian-20261101T000000Z.mgbak",
      "guardian-20261101T000000Z.mgbak.partial",
    ]);
    expect(result.kept).toEqual(["guardian-20261202T000000Z.mgbak"]);
    expect(await listBackupFiles(directory)).toHaveLength(1);
    expect(await pruneBackups(join(directory, "missing"), { retentionDays: 30, now })).toEqual({
      deleted: [],
      kept: [],
    });
  });
});

describe("topologicalOrder", () => {
  it("sorts parents first and breaks ties by name", () => {
    const order = topologicalOrder(
      ["tickets", "ticket_messages", "users", "audit_logs"],
      [
        { child: "ticket_messages", parent: "tickets" },
        { child: "tickets", parent: "users" },
        { child: "tickets", parent: "tickets" },
      ],
    );
    expect(order).toEqual(["audit_logs", "users", "tickets", "ticket_messages"]);
  });

  it("reports a cycle", () => {
    expect(() =>
      topologicalOrder(
        ["a", "b"],
        [
          { child: "a", parent: "b" },
          { child: "b", parent: "a" },
        ],
      ),
    ).toThrow("cycle");
  });
});

afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
});
