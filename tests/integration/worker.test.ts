import { randomBytes } from "node:crypto";
import { mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listBackupFiles } from "@guardian/backup";
import { EngagementService, GiveawayService } from "@guardian/community";
import {
  SettingsRepository,
  auditLogs,
  backups,
  createDatabase,
  dashboardSessions,
  ensureTenant,
  runWithTenant,
  setTenantEntitlementOverride,
  setTenantStatus,
  notificationDeliveries,
  type Database,
} from "@guardian/database";
import { MinecraftMonitor } from "@guardian/minecraft";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { SecurityConfigService, VerificationService } from "@guardian/security";
import { ExternalServiceError, NotFoundError, createLogger, sleep } from "@guardian/shared";
import { eq } from "drizzle-orm";
import {
  createJobRunner,
  pruneBackupsJob,
  type EnqueueOptions,
  type JobDependencies,
} from "../../apps/worker/src/jobs.js";
import {
  QUEUE,
  QUEUE_DEFINITIONS,
  buildSchedules,
  everySeconds,
  type QueueName,
} from "../../apps/worker/src/queues.js";
import { createWorker, type WorkerHandle } from "../../apps/worker/src/worker.js";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, TEST_TENANT_ID, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const MEMBER = "200000000000000002";
const GUILD = "900000000000000001";
const CHANNEL = "910000000000000002";
const MISSING_CHANNEL = "910000000000000009";
const ROLE = "920000000000000001";
const QUARANTINE_ROLE = "920000000000000002";

const logger = createLogger({ service: "worker-test", level: "fatal" });
const KEY = randomBytes(32);
const DAY = 86_400_000;

let testDb: TestDatabase;
let db: Database;
let catalogDb: Database;
let closeCatalogDb: (() => Promise<void>) | undefined;
let directory: string;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  const workerUrl = new URL(testDb.url);
  workerUrl.username = "guardian_worker";
  workerUrl.password = "guardian_worker_test_only";
  const restrictedWorker = createDatabase({
    connectionString: workerUrl.toString(),
    max: 2,
    applicationName: "guardian-worker-catalog-test",
  });
  catalogDb = restrictedWorker.db;
  closeCatalogDb = () => restrictedWorker.close();
});

afterAll(async () => {
  await closeCatalogDb?.();
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  directory = await mkdtemp(join(tmpdir(), "guardian-worker-"));
});

interface Harness {
  deps: JobDependencies;
  run: ReturnType<typeof createJobRunner>;
  discord: FakeDiscordGateway;
  enqueued: { queue: QueueName; payload: Record<string, unknown>; options?: EnqueueOptions }[];
  ping: { online: boolean };
}

function makeHarness(): Harness {
  const discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
  discord.addChannel({ id: CHANNEL, name: "alerts", type: 0 });
  const settings = new SettingsRepository(db, 0);
  const notifications = new NotificationService(db, discord, logger);
  const dispatcher = new NotificationRouter({ db, notifications, logger });
  const ping = { online: true };
  const monitor = new MinecraftMonitor({
    db,
    dispatcher,
    logger,
    ping: async () =>
      ping.online
        ? {
            online: true,
            latencyMs: 21,
            transportUsed: "tcp",
            version: "1.21.4",
            protocol: 769,
            playersOnline: 3,
            playersMax: 20,
            playerSample: [],
            motd: "Hello",
            favicon: null,
            gameType: null,
            level: null,
          }
        : Promise.reject(new Error("connection refused")),
  });
  const verification = new VerificationService({
    db,
    discord,
    settings,
    dispatcher,
    logger,
    ownerDiscordId: OWNER,
    publicBaseUrl: "http://localhost:3000",
    turnstileSecretKey: "",
    expectedHostname: "localhost",
  });
  const engagement = new EngagementService({ db, discord, settings, logger, guildId: GUILD, dispatcher });
  const giveaways = new GiveawayService({ db, discord, settings, logger, guildId: GUILD, dispatcher });
  const enqueued: Harness["enqueued"] = [];
  const deps: JobDependencies = {
    db,
    catalogDb,
    pool: testDb.handle.pool,
    discord,
    logger,
    guildId: GUILD,
    monitor,
    notifications,
    dispatcher,
    verification,
    giveaways,
    engagement,
    backup: { key: KEY, directory, retentionDays: 30 },
    enqueue: async (queue, payload, options) => {
      enqueued.push({ queue, payload, options });
      return `job-${enqueued.length}`;
    },
  };
  return { deps, run: createJobRunner(deps), discord, enqueued, ping };
}

function member(id: string, roleIds: string[] = []) {
  return {
    user: { id, username: `user-${id}`, globalName: null, discriminator: null, avatarUrl: null, bot: false },
    nick: null,
    roleIds,
    joinedAt: new Date().toISOString(),
    communicationDisabledUntil: null,
    pending: false,
  };
}

async function seedServer(
  overrides: { name?: string; enabled?: boolean; lastCheckAt?: Date | null; channel?: string | null } = {},
) {
  const result = await testDb.handle.pool.query<{ id: string }>(
    `INSERT INTO minecraft_servers (name, edition, address, port, enabled, polling_interval_seconds, notification_channel_id, last_check_at, created_by)
     VALUES ($1, 'java', 'play.example.com', 25565, $2, 60, $3, $4, $5) RETURNING id`,
    [
      overrides.name ?? "Survival",
      overrides.enabled ?? true,
      overrides.channel === undefined ? CHANNEL : overrides.channel,
      overrides.lastCheckAt ?? null,
      OWNER,
    ],
  );
  return result.rows[0]?.id ?? "";
}

async function seedCase(): Promise<string> {
  const result = await testDb.handle.pool.query<{ id: string }>(
    `INSERT INTO moderation_cases (guild_id, target_discord_id, moderator_discord_id, action, reason)
     VALUES ($1, $2, $3, 'timeout', 'test') RETURNING id`,
    [GUILD, MEMBER, OWNER],
  );
  return result.rows[0]?.id ?? "";
}

describe("minecraft jobs", () => {
  it("queues only servers that are due, with a per-server singleton key", async () => {
    const { deps, enqueued } = makeHarness();
    const due = await seedServer({ name: "Due" });
    await seedServer({ name: "Fresh", lastCheckAt: new Date() });
    await seedServer({ name: "Disabled", enabled: false });

    const result = await createJobRunner(deps)(QUEUE.minecraftDispatch, {});
    expect(result).toEqual({ servers: 1, queued: 1, maintenance: { started: 0, ended: 0, skipped: 0 } });
    expect(enqueued).toEqual([
      {
        queue: QUEUE.minecraftCheck,
        payload: {
          serverId: due,
          tenantId: expect.any(String),
          guildId: expect.stringMatching(/^\d{17,20}$/),
        },
        options: { singletonKey: due, singletonSeconds: 60 },
      },
    ]);
  });

  it("checks a server and records the result", async () => {
    const { run, discord, ping } = makeHarness();
    const id = await seedServer();

    expect(await run(QUEUE.minecraftCheck, { serverId: id })).toEqual({
      serverId: id,
      status: "online",
      transition: "went_online",
    });
    const server = await testDb.handle.pool.query<{ status: string; last_players_online: number }>(
      "SELECT status, last_players_online FROM minecraft_servers WHERE id = $1",
      [id],
    );
    expect(server.rows[0]).toEqual({ status: "online", last_players_online: 3 });

    // Two failed checks mark the server offline and alert once.
    ping.online = false;
    await run(QUEUE.minecraftCheck, { serverId: id });
    expect(await run(QUEUE.minecraftCheck, { serverId: id })).toEqual({
      serverId: id,
      status: "offline",
      transition: "went_offline",
    });
    expect(discord.messages).toHaveLength(1);
    expect(discord.messages[0]?.payload.embeds?.[0]?.title).toContain("offline");

    // A deleted or unknown server is skipped instead of failing the job.
    expect(await run(QUEUE.minecraftCheck, { serverId: "00000000-0000-4000-8000-000000000000" })).toEqual({
      serverId: "00000000-0000-4000-8000-000000000000",
      skipped: true,
    });
  });

  it("rejects a malformed payload", async () => {
    const { run } = makeHarness();
    await expect(run(QUEUE.minecraftCheck, { serverId: "not-a-uuid" })).rejects.toThrow();
    await expect(
      run(QUEUE.minecraftCheck, { serverId: "00000000-0000-4000-8000-000000000000", extra: 1 }),
    ).rejects.toThrow();
    await expect(run(QUEUE.minecraftDispatch, { serverId: "x" })).rejects.toThrow();
    await expect(run(QUEUE.backupCreate, { triggeredBy: "" })).rejects.toThrow();
  });
});

describe("moderation.expire", () => {
  it("lifts expired timeouts and bans, expires warnings and audits each change", async () => {
    const { run, discord } = makeHarness();
    const caseId = await seedCase();
    discord.timeouts.set(MEMBER, new Date());
    discord.bans.add(MEMBER);
    await testDb.handle.pool.query(
      `INSERT INTO punishments (case_id, target_discord_id, type, expires_at) VALUES
         ($1, $2, 'timeout', now() - interval '1 minute'),
         ($1, $2, 'ban', now() - interval '1 minute'),
         ($1, $2, 'timeout', now() + interval '1 hour'),
         ($1, $2, 'kick', now() - interval '1 minute')`,
      [caseId, MEMBER],
    );
    await testDb.handle.pool.query(
      `INSERT INTO warnings (case_id, target_discord_id, moderator_discord_id, reason, expires_at) VALUES
         ($1, $2, $3, 'old', now() - interval '1 day'),
         ($1, $2, $3, 'current', now() + interval '1 day')`,
      [caseId, MEMBER, OWNER],
    );

    expect(await run(QUEUE.moderationExpire, {})).toEqual({
      due: 3,
      timeouts: 1,
      bans: 1,
      ended: 3,
      failed: 0,
      warnings: 1,
    });
    expect(discord.callsTo("clearTimeout")).toHaveLength(1);
    expect(discord.callsTo("unbanMember")).toHaveLength(1);
    const statuses = await testDb.handle.pool.query<{ type: string; status: string }>(
      "SELECT type, status FROM punishments ORDER BY type, status",
    );
    // Enum columns sort by definition order: timeout, ban, kick.
    expect(statuses.rows).toEqual([
      { type: "timeout", status: "active" },
      { type: "timeout", status: "expired" },
      { type: "ban", status: "expired" },
      { type: "kick", status: "expired" },
    ]);
    const audit = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "moderation.punishment.expired"));
    expect(audit).toHaveLength(3);
    expect(audit[0]?.actorType).toBe("system");
    const warnings = await testDb.handle.pool.query<{ active: boolean }>(
      "SELECT active FROM warnings ORDER BY active",
    );
    expect(warnings.rows).toEqual([{ active: false }, { active: true }]);
  });

  it("keeps a punishment active when Discord is unreachable", async () => {
    const { run, discord } = makeHarness();
    const caseId = await seedCase();
    discord.failures.set("clearTimeout", new ExternalServiceError("Discord is down"));
    await testDb.handle.pool.query(
      `INSERT INTO punishments (case_id, target_discord_id, type, expires_at) VALUES ($1, $2, 'timeout', now() - interval '1 minute')`,
      [caseId, MEMBER],
    );

    expect(await run(QUEUE.moderationExpire, {})).toMatchObject({ ended: 0, failed: 1 });
    const rows = await testDb.handle.pool.query<{ status: string }>("SELECT status FROM punishments");
    expect(rows.rows).toEqual([{ status: "active" }]);
  });
});

describe("security.expire", () => {
  async function seedQuarantine(expiresAt: Date) {
    const verification = await testDb.handle.pool.query<{ id: string }>(
      `INSERT INTO member_verification (guild_id, discord_id, status, joined_at, account_created_at, account_age_hours)
       VALUES ($1, $2, 'quarantined', now() - interval '2 days', now() - interval '10 days', 240) RETURNING id`,
      [GUILD, MEMBER],
    );
    await testDb.handle.pool.query(
      `INSERT INTO quarantine_records (discord_id, reason, quarantined_by, expires_at) VALUES ($1, 'suspicious', $2, $3)`,
      [MEMBER, OWNER, expiresAt],
    );
    await testDb.handle.pool.query(
      `INSERT INTO verification_sessions (verification_id, discord_id, token_hash, expires_at)
       VALUES ($1, $2, $3, now() - interval '1 hour')`,
      [verification.rows[0]?.id, MEMBER, "a".repeat(64)],
    );
  }

  it("releases expired quarantines and expires verification links", async () => {
    const { run, discord } = makeHarness();
    await new SecurityConfigService(new SettingsRepository(db, 0), db).update(
      "quarantine",
      { roleId: QUARANTINE_ROLE, autoReleaseMinutes: 60, notifyChannelId: null },
      OWNER,
    );
    await seedQuarantine(new Date(Date.now() - 60_000));
    discord.addMember(member(MEMBER, [QUARANTINE_ROLE]));

    expect(await run(QUEUE.securityExpire, {})).toEqual({
      quarantines: 1,
      released: 1,
      failed: 0,
      sessions: 1,
    });
    expect(discord.callsTo("removeMemberRole")).toEqual([
      { method: "removeMemberRole", args: [MEMBER, QUARANTINE_ROLE, "Guardian: Quarantine period ended"] },
    ]);
    const record = await testDb.handle.pool.query<{ status: string; released_by: string }>(
      "SELECT status, released_by FROM quarantine_records",
    );
    expect(record.rows).toEqual([{ status: "released", released_by: "999999999999999999" }]);
    const verification = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM member_verification",
    );
    expect(verification.rows).toEqual([{ status: "released" }]);
    const session = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM verification_sessions",
    );
    expect(session.rows).toEqual([{ status: "expired" }]);
  });

  it("releases the record when the member has left the guild", async () => {
    const { run, discord } = makeHarness();
    await new SecurityConfigService(new SettingsRepository(db, 0), db).update(
      "quarantine",
      { roleId: QUARANTINE_ROLE, autoReleaseMinutes: 60, notifyChannelId: null },
      OWNER,
    );
    await seedQuarantine(new Date(Date.now() - 60_000));
    discord.failures.set("removeMemberRole", new NotFoundError("Member not found"));

    expect(await run(QUEUE.securityExpire, {})).toMatchObject({ released: 1, failed: 0 });
    const record = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM quarantine_records",
    );
    expect(record.rows).toEqual([{ status: "expired" }]);
  });

  it("leaves a quarantine that has not expired alone", async () => {
    const { run } = makeHarness();
    await seedQuarantine(new Date(Date.now() + 3_600_000));
    expect(await run(QUEUE.securityExpire, {})).toEqual({
      quarantines: 0,
      released: 0,
      failed: 0,
      sessions: 1,
    });
  });
});

describe("notifications.retry", () => {
  it("delivers pending rows and stops on a deleted channel", async () => {
    const { run, discord } = makeHarness();
    await testDb.handle.pool.query(
      `INSERT INTO notification_deliveries (tenant_id, dedupe_key, kind, channel_id, payload, status, created_at) VALUES
         ('${TEST_TENANT_ID}', 'a', 'minecraft.offline', $1, '{"content":"one"}'::jsonb, 'pending', now() - interval '1 minute'),
         ('${TEST_TENANT_ID}', 'b', 'minecraft.offline', $2, '{"content":"two"}'::jsonb, 'pending', now() - interval '1 minute'),
         ('${TEST_TENANT_ID}', 'c', 'minecraft.offline', $1, '{"content":"three"}'::jsonb, 'sent', now() - interval '1 minute'),
         ('${TEST_TENANT_ID}', 'd', 'minecraft.offline', $1, '{"content":"four"}'::jsonb, 'pending', now())`,
      [CHANNEL, MISSING_CHANNEL],
    );

    expect(await run(QUEUE.notificationsRetry, {})).toEqual({ attempted: 2, statusUpdates: 0 });
    expect(discord.messages.map((message) => message.payload.content)).toEqual(["one"]);
    const rows = await db.select().from(notificationDeliveries).orderBy(notificationDeliveries.dedupeKey);
    expect(rows.map((row) => row.status)).toEqual(["sent", "failed", "sent", "pending"]);
  });
});

describe("community.expire", () => {
  it("removes expired roles, ends giveaways and polls and sends announcements", async () => {
    const { run, discord } = makeHarness();
    discord.addMember(member(MEMBER, [ROLE]));
    await testDb.handle.pool.query(
      `INSERT INTO temporary_roles (discord_id, role_id, assigned_by, expires_at) VALUES
         ($1, $2, $3, now() - interval '1 minute'),
         ($1, $2, $3, now() + interval '1 hour')`,
      [MEMBER, ROLE, OWNER],
    );
    const giveaway = await testDb.handle.pool.query<{ id: string }>(
      `INSERT INTO giveaways (guild_id, channel_id, title, prize, winner_count, ends_at, created_by)
       VALUES ($1, $2, 'Diamonds', '64 diamonds', 1, now() - interval '1 minute', $3) RETURNING id`,
      [GUILD, CHANNEL, OWNER],
    );
    await testDb.handle.pool.query(`INSERT INTO giveaway_entries (giveaway_id, discord_id) VALUES ($1, $2)`, [
      giveaway.rows[0]?.id,
      MEMBER,
    ]);
    await testDb.handle.pool.query(
      `INSERT INTO polls (guild_id, channel_id, question, options, ends_at, created_by)
       VALUES ($1, $2, 'Best block?', $3::jsonb, now() - interval '1 minute', $4)`,
      [
        GUILD,
        CHANNEL,
        JSON.stringify([
          { id: "opt1", label: "Stone" },
          { id: "opt2", label: "Dirt" },
        ]),
        OWNER,
      ],
    );
    await testDb.handle.pool.query(
      `INSERT INTO scheduled_announcements (guild_id, channel_id, content, scheduled_for, created_by) VALUES
         ($1, $2, 'Server restart at 20:00', now() - interval '1 minute', $3),
         ($1, $4, 'Lost announcement', now() - interval '1 minute', $3),
         ($1, $2, 'Later', now() + interval '1 hour', $3)`,
      [GUILD, CHANNEL, OWNER, MISSING_CHANNEL],
    );

    expect(await run(QUEUE.communityExpire, {})).toEqual({
      roles: 1,
      rolesEnded: 1,
      giveaways: 1,
      polls: 1,
      pollsClosed: 1,
      announcements: 2,
      announcementsSent: 1,
      giveawayReminders: 0,
      eventReminders: 0,
      failed: 1,
    });
    expect(discord.callsTo("removeMemberRole")).toHaveLength(1);
    expect(discord.messages.map((message) => message.payload.content)).toEqual([
      "🎉 **Diamonds** ended. Winners: <@200000000000000002>",
      undefined,
      "Server restart at 20:00",
    ]);
    expect(discord.messages[1]?.payload.embeds?.[0]).toMatchObject({
      title: "Poll closed",
      description: "Best block?",
      fields: [
        { name: "Stone", value: "0 vote(s)", inline: true },
        { name: "Dirt", value: "0 vote(s)", inline: true },
      ],
    });

    const roles = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM temporary_roles ORDER BY status",
    );
    expect(roles.rows).toEqual([{ status: "active" }, { status: "expired" }]);
    const ended = await testDb.handle.pool.query<{ status: string; winners: string[] }>(
      "SELECT status, winners FROM giveaways",
    );
    expect(ended.rows).toEqual([{ status: "ended", winners: [MEMBER] }]);
    const polls = await testDb.handle.pool.query<{ status: string }>("SELECT status FROM polls");
    expect(polls.rows).toEqual([{ status: "closed" }]);
    const announcements = await testDb.handle.pool.query<{ content: string; status: string }>(
      "SELECT content, status FROM scheduled_announcements ORDER BY content",
    );
    expect(announcements.rows).toEqual([
      { content: "Later", status: "pending" },
      { content: "Lost announcement", status: "failed" },
      { content: "Server restart at 20:00", status: "sent" },
    ]);
  });
});

describe("maintenance.prune", () => {
  it("deletes expired and old operational data but keeps the audit log", async () => {
    const { run } = makeHarness();
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.history_days",
      enabled: true,
      limitValue: 90,
      grantedBy: OWNER,
    });
    const user = await testDb.handle.pool.query<{ id: string }>(
      `INSERT INTO users (discord_id, username) VALUES ($1, 'member') RETURNING id`,
      [MEMBER],
    );
    const userId = user.rows[0]?.id;
    await db.insert(dashboardSessions).values([
      {
        tokenHash: "1".repeat(64),
        userId: userId ?? "",
        discordId: MEMBER,
        csrfToken: "csrf",
        expiresAt: new Date(Date.now() - 30 * DAY),
      },
      {
        tokenHash: "2".repeat(64),
        userId: userId ?? "",
        discordId: MEMBER,
        csrfToken: "csrf",
        expiresAt: new Date(Date.now() - DAY),
      },
    ]);
    await testDb.handle.pool.query(
      `INSERT INTO notification_deliveries (tenant_id, dedupe_key, kind, channel_id, payload, status, created_at) VALUES
         ('${TEST_TENANT_ID}', 'old', 'minecraft.offline', $1, '{}'::jsonb, 'sent', now() - interval '60 days'),
         ('${TEST_TENANT_ID}', 'new', 'minecraft.offline', $1, '{}'::jsonb, 'sent', now() - interval '2 days')`,
      [CHANNEL],
    );
    const verification = await testDb.handle.pool.query<{ id: string }>(
      `INSERT INTO member_verification (guild_id, discord_id, joined_at, account_created_at, account_age_hours)
       VALUES ($1, $2, now(), now(), 1) RETURNING id`,
      [GUILD, MEMBER],
    );
    const session = await testDb.handle.pool.query<{ id: string }>(
      `INSERT INTO verification_sessions (verification_id, discord_id, token_hash, expires_at, status)
       VALUES ($1, $2, $3, now() + interval '1 day', 'completed') RETURNING id`,
      [verification.rows[0]?.id, MEMBER, "b".repeat(64)],
    );
    await testDb.handle.pool.query(
      `INSERT INTO verification_attempts (session_id, discord_id, attempt_number, turnstile_token_hash, idempotency_key, turnstile_success, outcome, created_at)
       VALUES ($1, $2, 1, $3, $4, true, 'verified', now() - interval '120 days')`,
      [session.rows[0]?.id, MEMBER, "c".repeat(64), "d".repeat(64)],
    );
    await testDb.handle.pool.query(
      `INSERT INTO security_events (guild_id, type, severity, description, created_at) VALUES
         ($1, 'join', 'low', 'old', now() - interval '200 days'),
         ($1, 'join', 'low', 'recent', now() - interval '2 days')`,
      [GUILD],
    );
    const serverId = await seedServer();
    await testDb.handle.pool.query(
      `INSERT INTO server_checks (server_id, online, checked_at) VALUES
         ($1, true, now() - interval '120 days'),
         ($1, true, now() - interval '1 day')`,
      [serverId],
    );
    await testDb.handle.pool.query(
      `INSERT INTO audit_logs (actor_id, actor_type, action, result, created_at) VALUES ('console', 'console', 'ancient', 'success', now() - interval '10 years')`,
    );

    expect(await run(QUEUE.maintenancePrune, {})).toEqual({
      sessions: 1,
      oauthStates: 0,
      notifications: 1,
      verificationAttempts: 1,
      securityEvents: 1,
      minecraftChecks: 1,
    });
    const counts = await testDb.handle.pool.query<{ table_name: string; count: string }>(
      `SELECT 'sessions' AS table_name, count(*)::text AS count FROM dashboard_sessions
       UNION ALL SELECT 'deliveries', count(*)::text FROM notification_deliveries
       UNION ALL SELECT 'attempts', count(*)::text FROM verification_attempts
       UNION ALL SELECT 'events', count(*)::text FROM security_events
       UNION ALL SELECT 'checks', count(*)::text FROM server_checks
       UNION ALL SELECT 'audit', count(*)::text FROM audit_logs`,
    );
    // The audit log gained the prune record and kept the ten-year-old entry.
    expect(Object.fromEntries(counts.rows.map((row) => [row.table_name, Number(row.count)]))).toEqual({
      sessions: 1,
      deliveries: 1,
      attempts: 0,
      events: 1,
      checks: 1,
      audit: 2,
    });
  });
});

describe("backup jobs", () => {
  it("creates, verifies and records a backup, then prunes it", async () => {
    const { deps, run } = makeHarness();
    await seedServer();
    deps.now = () => new Date("2026-12-03T21:45:00Z");

    const created = await run(QUEUE.backupCreate, { triggeredBy: "system:worker" });
    // The dump holds the server plus the backup record created for the run itself.
    expect(created).toMatchObject({ verified: true, errors: [] });
    // The fixture rows plus the compatibility tenant, plan and subscription.
    expect((created as { rows: number }).rows).toBeGreaterThanOrEqual(2);
    const fileName = String(created.fileName);
    expect(fileName).toBe("guardian-20261203T214500Z.mgbak");

    const [record] = await db.select().from(backups);
    expect(record).toMatchObject({
      filename: fileName,
      status: "verified",
      triggeredBy: "system:worker",
      verificationResult: "ok",
    });
    expect(record?.sizeBytes).toBe(Number(created.sizeBytes));
    expect(record?.checksumSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(record?.retentionExpiresAt?.getTime()).toBe(new Date("2026-12-03T21:45:00Z").getTime() + 30 * DAY);
    expect(record?.metadata).toMatchObject({ tables: 67 });
    expect((record?.metadata as { rows: number }).rows).toBeGreaterThanOrEqual(2);
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, "backup.created"));
    expect(audit[0]?.actorType).toBe("system");

    // The same second cannot produce a second file with the same name; the
    // job fails and the retry a little later writes a fresh file.
    await expect(run(QUEUE.backupCreate, { triggeredBy: "system:worker" })).rejects.toThrow();
    expect(await db.select().from(backups)).toHaveLength(1);
    expect(await listBackupFiles(directory)).toHaveLength(1);

    const backupMtime = new Date("2026-12-03T21:45:00Z");
    await utimes(join(directory, fileName), backupMtime, backupMtime);
    deps.now = () => new Date("2026-12-04T21:45:00Z");
    deps.backup.retentionDays = 0;
    expect(await pruneBackupsJob(deps)).toEqual({ deleted: 1, kept: 0 });
    const [pruned] = await db.select().from(backups).where(eq(backups.filename, fileName));
    expect(pruned?.status).toBe("deleted");
  });

  it("records a failed backup when the directory is unusable", async () => {
    const { deps, run } = makeHarness();
    const blocker = join(directory, "blocked");
    await writeFile(blocker, "not a directory");
    deps.backup.directory = blocker;

    await expect(run(QUEUE.backupCreate, { triggeredBy: "console" })).rejects.toThrow();
    const [record] = await db.select().from(backups);
    expect(record?.status).toBe("failed");
    expect(record?.errorMessage).toBeTruthy();
  });
});

describe("schedules", () => {
  it("builds cron expressions for the dispatch interval", () => {
    expect(everySeconds(10)).toBe("*/10 * * * * *");
    expect(everySeconds(30)).toBe("*/30 * * * * *");
    expect(everySeconds(60)).toBe("0 */1 * * * *");
    expect(everySeconds(120)).toBe("0 */2 * * * *");
    expect(everySeconds(90)).toBe("0 * * * * *");
    const schedules = buildSchedules(30);
    // Every queue except the per-server check has a recurring schedule.
    expect(schedules.map((schedule) => schedule.queue)).toEqual(
      QUEUE_DEFINITIONS.map((definition) => definition.name).filter((name) => name !== QUEUE.minecraftCheck),
    );
    // Sub-minute jobs use six fields (seconds first), daily jobs five.
    expect(schedules.filter((schedule) => schedule.cron.split(" ").length === 6)).toHaveLength(5);
    expect(schedules.filter((schedule) => schedule.cron.split(" ").length === 5)).toHaveLength(3);
  });
});

describe("pg-boss runtime", () => {
  it("registers queues and schedules and runs a job end to end", async () => {
    const harness = makeHarness();
    await testDb.handle.pool.query(
      `INSERT INTO notification_deliveries (tenant_id, dedupe_key, kind, channel_id, payload, status, created_at)
       VALUES ('${TEST_TENANT_ID}', 'queued', 'minecraft.offline', $1, '{"content":"queued"}'::jsonb, 'pending', now() - interval '1 minute')`,
      [CHANNEL],
    );
    let worker: WorkerHandle | undefined;
    worker = createWorker({
      ...harness.deps,
      connectionString: testDb.url,
      pgBossSchema: "pgboss",
      dispatchSeconds: 30,
      pollingIntervalSeconds: 1,
      retryLimit: 0,
      enqueue: (queue, payload, options) =>
        worker?.boss.send(
          queue,
          payload,
          options?.singletonKey
            ? { singletonKey: options.singletonKey, singletonSeconds: options.singletonSeconds }
            : undefined,
        ) ?? Promise.resolve(null),
    });

    try {
      await worker.start();
      const queues = await worker.boss.getQueues();
      expect(
        queues
          .map((queue) => queue.name)
          .filter((name) => !name.startsWith("__pgboss__"))
          .sort(),
      ).toEqual(QUEUE_DEFINITIONS.map((definition) => definition.name).sort());
      const schedules = await worker.boss.getSchedules();
      expect(schedules).toHaveLength(8);
      expect(schedules.every((schedule) => schedule.timezone === "UTC")).toBe(true);

      const mirrored = await testDb.handle.pool.query<{ queue: string; cron: string }>(
        "SELECT queue, cron FROM scheduled_jobs ORDER BY queue",
      );
      expect(mirrored.rows).toHaveLength(8);
      const health = await testDb.handle.pool.query<{ status: string }>(
        "SELECT status FROM system_health WHERE component = 'worker'",
      );
      expect(health.rows).toEqual([{ status: "healthy" }]);
      expect(await worker.health()).toEqual({
        database: { status: "ok", latencyMs: expect.any(Number) },
        queue: { status: "ok" },
        worker: { status: "ok" },
      });

      const jobId = await worker.boss.send(QUEUE.notificationsRetry, {});
      expect(jobId).toBeTruthy();
      let state = "created";
      for (let attempt = 0; attempt < 200 && state !== "completed" && state !== "failed"; attempt += 1) {
        await sleep(50);
        const job = await worker.boss.getJobById(QUEUE.notificationsRetry, jobId ?? "");
        state = job?.state ?? "missing";
      }
      expect(state).toBe("completed");
      expect(harness.discord.messages.map((message) => message.payload.content)).toEqual(["queued"]);
      const run = await testDb.handle.pool.query<{ last_status: string }>(
        "SELECT last_status FROM scheduled_jobs WHERE queue = $1",
        [QUEUE.notificationsRetry],
      );
      expect(run.rows).toEqual([{ last_status: "completed" }]);

      // A job with an invalid payload fails without retrying.
      const badId = await worker.boss.send(QUEUE.minecraftCheck, { serverId: "nope" });
      let badState = "created";
      for (
        let attempt = 0;
        attempt < 200 && badState !== "completed" && badState !== "failed";
        attempt += 1
      ) {
        await sleep(50);
        const job = await worker.boss.getJobById(QUEUE.minecraftCheck, badId ?? "");
        badState = job?.state ?? "missing";
      }
      expect(badState).toBe("failed");
    } finally {
      await worker.stop();
    }
    const health = await testDb.handle.pool.query<{ status: string }>(
      "SELECT status FROM system_health WHERE component = 'worker'",
    );
    expect(health.rows).toEqual([{ status: "down" }]);
    expect((await worker.health()).worker).toEqual({ status: "fail", message: "not started" });
  }, 60_000);
});

describe("multi-tenant monitoring boundaries", () => {
  it("atomically enforces Minecraft server limits for simultaneous creations", async () => {
    const { deps } = makeHarness();
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.servers",
      enabled: true,
      limitValue: 2,
      grantedBy: OWNER,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        runWithTenant({ tenantId: TEST_TENANT_ID, guildId: GUILD }, () =>
          deps.monitor.createServer(
            { name: `Server ${i}`, edition: "java", address: "play.example.com" },
            OWNER,
          ),
        ),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(8);
    const count = await testDb.handle.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM minecraft_servers WHERE tenant_id = $1 AND deleted_at IS NULL",
      [TEST_TENANT_ID],
    );
    expect(count.rows[0]?.count).toBe("2");
  });

  it("dispatches only each tenant's own Java servers and ignores preserved unsupported records", async () => {
    const { deps, run, enqueued } = makeHarness();
    const other = (
      await ensureTenant(db, { guildId: "900000000000000002", name: "Other", guildOwnerDiscordId: OWNER })
    ).tenant;
    const a = await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: GUILD }, () =>
      deps.monitor.createServer({ name: "Java A", edition: "java", address: "play.example.com" }, OWNER),
    );
    const b = await runWithTenant({ tenantId: other.id, guildId: other.guildId }, () =>
      deps.monitor.createServer({ name: "Java B", edition: "java", address: "play.example.com" }, OWNER),
    );
    const legacy = await testDb.handle.pool.query<{ id: string }>(
      "INSERT INTO minecraft_servers (tenant_id, name, edition, address, port, enabled, created_by) VALUES ($1, 'Legacy', 'bedrock', 'play.example.com', 19132, true, $2) RETURNING id",
      [other.id, OWNER],
    );
    await run(QUEUE.minecraftDispatch, {});
    expect(
      enqueued.filter((entry) => entry.queue === QUEUE.minecraftCheck).map((entry) => entry.payload),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ serverId: a.id, tenantId: TEST_TENANT_ID, guildId: GUILD }),
        expect.objectContaining({ serverId: b.id, tenantId: other.id, guildId: other.guildId }),
      ]),
    );
    expect(enqueued.filter((entry) => entry.queue === QUEUE.minecraftCheck)).toHaveLength(2);
    expect(
      await runWithTenant({ tenantId: other.id, guildId: other.guildId }, () =>
        deps.monitor.checkServer(legacy.rows[0]!.id),
      ),
    ).toBeNull();
    expect(
      (await testDb.handle.pool.query("SELECT id FROM minecraft_servers WHERE id = $1", [legacy.rows[0]!.id]))
        .rowCount,
    ).toBe(1);
  });

  it("rechecks status, guild and monitoring entitlement on queued jobs", async () => {
    const { deps, run } = makeHarness();
    const server = await deps.monitor.createServer(
      { name: "Queued", edition: "java", address: "play.example.com" },
      OWNER,
    );
    const payload = { serverId: server.id, tenantId: TEST_TENANT_ID, guildId: GUILD };
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.monitoring",
      enabled: false,
      limitValue: null,
      grantedBy: OWNER,
    });
    expect(await run(QUEUE.minecraftCheck, payload)).toMatchObject({ skipped: true });
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.monitoring",
      enabled: true,
      limitValue: null,
      grantedBy: OWNER,
    });
    expect(await run(QUEUE.minecraftCheck, { ...payload, guildId: "900000000000000002" })).toMatchObject({
      skipped: true,
    });
    await setTenantStatus(db, TEST_TENANT_ID, { status: "suspended", actorId: OWNER });
    expect(await run(QUEUE.minecraftCheck, payload)).toMatchObject({ skipped: true });
    expect(
      (await testDb.handle.pool.query("SELECT id FROM server_checks WHERE server_id = $1", [server.id]))
        .rowCount,
    ).toBe(0);
  });

  it("prunes each tenant's checks using its own retention and preserves unlimited history", async () => {
    const { deps, run } = makeHarness();
    const other = (
      await ensureTenant(db, { guildId: "900000000000000002", name: "Other", guildOwnerDiscordId: OWNER })
    ).tenant;
    const a = await runWithTenant({ tenantId: TEST_TENANT_ID, guildId: GUILD }, () =>
      deps.monitor.createServer({ name: "History A", edition: "java", address: "play.example.com" }, OWNER),
    );
    const b = await runWithTenant({ tenantId: other.id, guildId: other.guildId }, () =>
      deps.monitor.createServer({ name: "History B", edition: "java", address: "play.example.com" }, OWNER),
    );
    for (const server of [a, b]) {
      for (const days of [20, 40, 100, 400]) {
        await testDb.handle.pool.query(
          "INSERT INTO server_checks (tenant_id, server_id, online, checked_at) VALUES ($1, $2, true, now() - ($3 * interval '1 day'))",
          [server.tenantId, server.id, days],
        );
      }
    }
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.history_days",
      enabled: true,
      limitValue: 30,
      grantedBy: OWNER,
    });
    await setTenantEntitlementOverride(db, {
      tenantId: other.id,
      feature: "minecraft.history_days",
      enabled: true,
      limitValue: 365,
      grantedBy: OWNER,
    });
    await run(QUEUE.maintenancePrune, {});
    const remaining = await testDb.handle.pool.query<{ tenant_id: string; count: string }>(
      "SELECT tenant_id, count(*)::text AS count FROM server_checks GROUP BY tenant_id",
      [],
    );
    expect(remaining.rows).toEqual(
      expect.arrayContaining([
        { tenant_id: TEST_TENANT_ID, count: "1" },
        { tenant_id: other.id, count: "3" },
      ]),
    );
    await setTenantEntitlementOverride(db, {
      tenantId: other.id,
      feature: "minecraft.history_days",
      enabled: false,
      limitValue: null,
      grantedBy: OWNER,
    });
    await testDb.handle.pool.query(
      "UPDATE server_checks SET checked_at = now() - interval '500 days' WHERE tenant_id = $1",
      [other.id],
    );
    await run(QUEUE.maintenancePrune, {});
    expect(
      (await testDb.handle.pool.query("SELECT id FROM server_checks WHERE tenant_id = $1", [other.id]))
        .rowCount,
    ).toBe(3);
  });
});
