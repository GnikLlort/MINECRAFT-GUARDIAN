import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appeals,
  auditLogs,
  economyAccounts,
  economyTransactions,
  levelProfiles,
  lockdownSnapshots,
  memberVerification,
  minecraftServers,
  moderationCases,
  notificationDeliveries,
  punishments,
  quarantineRecords,
  raidIncidents,
  riskAssessments,
  securityEvents,
  serverIncidents,
  tickets,
  uptimeAggregates,
  verificationSessions,
  warnings,
  type Database,
} from "@guardian/database";
import { AnalyticsService, bucketStarts } from "@guardian/analytics";
import { ValidationError } from "@guardian/shared";
import { TEST_TENANT_ID, createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const GUILD = "900000000000000001";
const MOD = "300000000000000003";
const ALICE = "500000000000000005";
const BOB = "500000000000000006";
const CAROL = "500000000000000007";

const NOW = new Date("2026-04-10T12:00:00.000Z");
const DAY = 86_400_000;
/** One hour before NOW, so seeded rows fall inside a range that ends at NOW. */
const RECENT = new Date(NOW.getTime() - 3_600_000);

let testDb: TestDatabase;
let db: Database;
let analytics: AnalyticsService;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  analytics = new AnalyticsService(db, { now: () => NOW, cacheTtlMs: 0 });
});

function first<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("insert returned no row");
  return row;
}

async function seedCase(overrides: Partial<typeof moderationCases.$inferInsert> = {}) {
  return first(
    await db
      .insert(moderationCases)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        targetDiscordId: ALICE,
        moderatorDiscordId: MOD,
        action: "warn",
        reason: "r",
        createdAt: RECENT,
        ...overrides,
      })
      .returning(),
  );
}

async function seedMember(discordId: string, status: "verified" | "pending" | "quarantined" = "verified") {
  return first(
    await db
      .insert(memberVerification)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        discordId,
        status,
        joinedAt: RECENT,
        accountCreatedAt: RECENT,
        accountAgeHours: 100,
        createdAt: RECENT,
      })
      .returning(),
  );
}

async function seedSession(
  verificationId: string,
  tokenHash: string,
  status: "pending" | "oauth_completed" | "completed" | "expired" | "revoked",
) {
  return first(
    await db
      .insert(verificationSessions)
      .values({
        tenantId: TEST_TENANT_ID,
        verificationId,
        discordId: ALICE,
        tokenHash,
        status,
        expiresAt: NOW,
        createdAt: RECENT,
      })
      .returning(),
  );
}

async function seedServer(overrides: Partial<typeof minecraftServers.$inferInsert> = {}) {
  return first(
    await db
      .insert(minecraftServers)
      .values({
        tenantId: TEST_TENANT_ID,
        name: "SMP",
        edition: "java",
        address: "smp.example",
        port: 25565,
        status: "online",
        createdBy: MOD,
        ...overrides,
      })
      .returning(),
  );
}

describe("resolveRange", () => {
  it("defaults to the last 30 days", () => {
    const range = analytics.resolveRange();
    expect(range.to.toISOString()).toBe(NOW.toISOString());
    expect(range.from.toISOString()).toBe(new Date(NOW.getTime() - 30 * DAY).toISOString());
    expect(analytics.resolveRange({ days: 7 }).from.toISOString()).toBe(
      new Date(NOW.getTime() - 7 * DAY).toISOString(),
    );
  });

  it("validates the bounds", () => {
    expect(() => analytics.resolveRange({ from: "not-a-date" })).toThrow(ValidationError);
    expect(() => analytics.resolveRange({ from: NOW, to: NOW })).toThrow(ValidationError);
    expect(() => analytics.resolveRange({ from: new Date(NOW.getTime() + DAY) })).toThrow(ValidationError);
    expect(() => analytics.resolveRange({ days: 0 })).toThrow(ValidationError);
    expect(() => analytics.resolveRange({ days: 400 })).toThrow(ValidationError);
    expect(() => analytics.resolveRange({ from: new Date(NOW.getTime() - 400 * DAY) })).toThrow(
      ValidationError,
    );
    const explicit = analytics.resolveRange({
      from: "2026-04-01T00:00:00.000Z",
      to: "2026-04-02T00:00:00.000Z",
    });
    expect(explicit.from.toISOString()).toBe("2026-04-01T00:00:00.000Z");
  });
});

describe("bucketStarts", () => {
  it("lists every bucket in the range", () => {
    const range = { from: new Date("2026-04-01T05:30:00.000Z"), to: new Date("2026-04-03T05:30:00.000Z") };
    // 48 whole hours plus the final partial bucket.
    expect(bucketStarts(range, "hour")).toHaveLength(49);
    expect(bucketStarts(range, "hour")[0]).toBe("2026-04-01T05:00:00.000Z");
    expect(bucketStarts(range, "day")).toEqual([
      "2026-04-01T00:00:00.000Z",
      "2026-04-02T00:00:00.000Z",
      "2026-04-03T00:00:00.000Z",
    ]);
    // 2026-04-01 is a Wednesday, so the range sits in the week starting Monday 2026-03-30.
    expect(bucketStarts(range, "week")).toEqual(["2026-03-30T00:00:00.000Z"]);
  });
});

describe("overview", () => {
  it("returns zeros for an empty database", async () => {
    const overview = await analytics.overview();
    expect(overview.generatedAt).toBe(NOW.toISOString());
    expect(overview.members).toEqual({ known: 0, verified: 0, pending: 0, quarantined: 0 });
    expect(overview.moderation).toEqual({ cases: 0, warnings: 0, activePunishments: 0, pendingAppeals: 0 });
    expect(overview.security).toEqual({
      verificationsCompleted: 0,
      raids: 0,
      activeLockdowns: 0,
      highSeverityEvents: 0,
    });
    expect(overview.community).toEqual({
      ticketsOpened: 0,
      openTickets: 0,
      economyAccounts: 0,
      economySupply: 0,
    });
    expect(overview.minecraft).toEqual({ servers: 0, online: 0, offline: 0, openIncidents: 0 });
    expect(overview.notifications).toEqual({ sent: 0, failed: 0, pending: 0 });
  });

  it("summarises every domain", async () => {
    const alice = await seedMember(ALICE, "verified");
    const bob = await seedMember(BOB, "pending");
    await db
      .insert(quarantineRecords)
      .values({ tenantId: TEST_TENANT_ID, discordId: CAROL, reason: "raid", quarantinedBy: MOD });
    const warnCase = await seedCase({ action: "warn", createdAt: new Date(NOW.getTime() - DAY) });
    await seedCase({ targetDiscordId: BOB, action: "ban", createdAt: new Date(NOW.getTime() - 2 * DAY) });
    await db
      .insert(warnings)
      .values({
        tenantId: TEST_TENANT_ID,
        caseId: warnCase.id,
        targetDiscordId: ALICE,
        moderatorDiscordId: MOD,
        reason: "spam",
        createdAt: RECENT,
      });
    await db
      .insert(punishments)
      .values({
        tenantId: TEST_TENANT_ID,
        caseId: warnCase.id,
        targetDiscordId: BOB,
        type: "ban",
        status: "active",
      });
    await db
      .insert(appeals)
      .values({
        tenantId: TEST_TENANT_ID,
        caseId: warnCase.id,
        targetDiscordId: BOB,
        submittedBy: BOB,
        reason: "sorry",
        createdAt: RECENT,
      });
    await seedSession(alice.id, "h1", "completed");
    await seedSession(bob.id, "h2", "pending");
    await db
      .insert(raidIncidents)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "join_flood",
        severity: "high",
        startedAt: RECENT,
        detectedBy: "system",
      });
    await db
      .insert(lockdownSnapshots)
      .values({ tenantId: TEST_TENANT_ID, guildId: GUILD, reason: "raid", triggeredBy: MOD });
    await db.insert(securityEvents).values([
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "raid.detected",
        severity: "critical",
        description: "join flood",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "spam",
        severity: "low",
        description: "spam",
        createdAt: RECENT,
      },
    ]);
    await db
      .insert(tickets)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "general",
        ownerDiscordId: ALICE,
        subject: "Help",
        createdAt: RECENT,
      });
    await db.insert(economyAccounts).values([
      { tenantId: TEST_TENANT_ID, discordId: ALICE, balance: 400 },
      { tenantId: TEST_TENANT_ID, discordId: BOB, balance: 600 },
    ]);
    const server = await seedServer();
    await db
      .insert(serverIncidents)
      .values({
        tenantId: TEST_TENANT_ID,
        serverId: server.id,
        status: "open",
        startedAt: RECENT,
        detectedAt: NOW,
      });
    await db.insert(notificationDeliveries).values([
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n1",
        kind: "test",
        channelId: GUILD,
        status: "sent",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n2",
        kind: "test",
        channelId: GUILD,
        status: "failed",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n3",
        kind: "test",
        channelId: GUILD,
        status: "pending",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n4",
        kind: "test",
        channelId: GUILD,
        status: "skipped",
        createdAt: RECENT,
      },
    ]);

    const overview = await analytics.overview();
    expect(overview.members).toEqual({ known: 2, verified: 1, pending: 1, quarantined: 1 });
    expect(overview.moderation).toEqual({ cases: 2, warnings: 1, activePunishments: 1, pendingAppeals: 1 });
    expect(overview.security).toEqual({
      verificationsCompleted: 1,
      raids: 1,
      activeLockdowns: 1,
      highSeverityEvents: 1,
    });
    expect(overview.community).toEqual({
      ticketsOpened: 1,
      openTickets: 1,
      economyAccounts: 2,
      economySupply: 1000,
    });
    expect(overview.minecraft).toEqual({ servers: 1, online: 1, offline: 0, openIncidents: 1 });
    expect(overview.notifications).toEqual({ sent: 1, failed: 1, pending: 1 });
  });
});

describe("moderation", () => {
  beforeEach(async () => {
    const warn = await seedCase({
      action: "warn",
      source: "manual",
      createdAt: new Date("2026-04-08T10:00:00Z"),
    });
    const timeout = await seedCase({
      action: "timeout",
      source: "automod",
      createdAt: new Date("2026-04-09T10:00:00Z"),
    });
    const ban = await seedCase({
      targetDiscordId: BOB,
      action: "ban",
      source: "automod",
      createdAt: new Date("2026-04-09T14:00:00Z"),
    });
    await seedCase({
      targetDiscordId: BOB,
      action: "note",
      reason: "deleted",
      createdAt: new Date("2026-04-09T15:00:00Z"),
      deletedAt: NOW,
    });
    await seedCase({
      targetDiscordId: BOB,
      action: "kick",
      reason: "old",
      createdAt: new Date("2026-01-01T00:00:00Z"),
    });
    await db.insert(warnings).values([
      {
        tenantId: TEST_TENANT_ID,
        caseId: warn.id,
        targetDiscordId: ALICE,
        moderatorDiscordId: MOD,
        reason: "a",
        severity: "minor",
        createdAt: new Date("2026-04-08T10:00:00Z"),
      },
      {
        tenantId: TEST_TENANT_ID,
        caseId: timeout.id,
        targetDiscordId: ALICE,
        moderatorDiscordId: MOD,
        reason: "b",
        severity: "severe",
        createdAt: new Date("2026-04-09T10:00:00Z"),
      },
    ]);
    await db.insert(punishments).values([
      { tenantId: TEST_TENANT_ID, caseId: ban.id, targetDiscordId: BOB, type: "ban", status: "active" },
      {
        tenantId: TEST_TENANT_ID,
        caseId: timeout.id,
        targetDiscordId: ALICE,
        type: "timeout",
        status: "active",
      },
      {
        tenantId: TEST_TENANT_ID,
        caseId: warn.id,
        targetDiscordId: ALICE,
        type: "kick",
        status: "completed",
      },
    ]);
    await db.insert(appeals).values([
      {
        tenantId: TEST_TENANT_ID,
        caseId: ban.id,
        targetDiscordId: BOB,
        submittedBy: BOB,
        reason: "x",
        status: "pending",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        caseId: timeout.id,
        targetDiscordId: ALICE,
        submittedBy: ALICE,
        reason: "y",
        status: "denied",
        createdAt: RECENT,
      },
    ]);
  });

  it("aggregates cases by action, source and day", async () => {
    const metrics = await analytics.moderation({ days: 7 });
    expect(metrics.cases).toBe(3);
    // Ordered by count; ties follow the enum definition order.
    expect(metrics.casesByAction).toEqual([
      { key: "warn", count: 1 },
      { key: "timeout", count: 1 },
      { key: "ban", count: 1 },
    ]);
    expect(metrics.casesBySource).toEqual([
      { key: "automod", count: 2 },
      { key: "manual", count: 1 },
    ]);
    expect(metrics.automodShare).toBeCloseTo(2 / 3, 5);
    expect(metrics.casesSeries).toEqual([
      { bucket: "2026-04-08T00:00:00.000Z", value: 1 },
      { bucket: "2026-04-09T00:00:00.000Z", value: 2 },
    ]);
    expect(metrics.warningsBySeverity).toEqual([
      { key: "minor", count: 1 },
      { key: "severe", count: 1 },
    ]);
    expect(metrics.activePunishmentsByType).toEqual([
      { key: "timeout", count: 1 },
      { key: "ban", count: 1 },
    ]);
    expect(metrics.appeals).toEqual([
      { key: "pending", count: 1 },
      { key: "denied", count: 1 },
    ]);
    expect(metrics.topModerators).toEqual([{ key: MOD, count: 3 }]);
    expect(metrics.topTargets).toEqual([
      { key: ALICE, count: 2 },
      { key: BOB, count: 1 },
    ]);
  });

  it("honours the range", async () => {
    const metrics = await analytics.moderation({ from: "2026-04-09T00:00:00Z", to: "2026-04-10T00:00:00Z" });
    expect(metrics.cases).toBe(2);
    expect(metrics.automodShare).toBe(1);
  });
});

describe("security", () => {
  it("builds the verification funnel and risk bands", async () => {
    const alice = await seedMember(ALICE, "verified");
    const bob = await seedMember(BOB, "quarantined");
    const carol = await seedMember(CAROL, "pending");
    await seedSession(alice.id, "h1", "completed");
    await seedSession(bob.id, "h2", "oauth_completed");
    await seedSession(carol.id, "h3", "expired");
    await seedSession(alice.id, "h4", "revoked");
    await db.insert(riskAssessments).values([
      {
        tenantId: TEST_TENANT_ID,
        discordId: ALICE,
        context: "join",
        score: 10,
        signals: [],
        action: "allow",
        policyVersion: "1",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        discordId: BOB,
        context: "join",
        score: 45,
        signals: [],
        action: "challenge",
        policyVersion: "1",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        discordId: CAROL,
        context: "join",
        score: 95,
        signals: [],
        action: "contain",
        policyVersion: "1",
        createdAt: RECENT,
      },
    ]);
    await db.insert(securityEvents).values([
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "raid.detected",
        severity: "critical",
        description: "x",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "raid.detected",
        severity: "high",
        description: "y",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "spam",
        severity: "low",
        description: "z",
        createdAt: RECENT,
      },
    ]);
    await db.insert(raidIncidents).values([
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "join_flood",
        severity: "high",
        startedAt: RECENT,
        detectedBy: "system",
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "join_flood",
        severity: "medium",
        startedAt: RECENT,
        detectedBy: "system",
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "mass_ban",
        severity: "critical",
        startedAt: RECENT,
        detectedBy: "system",
      },
    ]);
    await db
      .insert(quarantineRecords)
      .values({ tenantId: TEST_TENANT_ID, discordId: BOB, reason: "raid", quarantinedBy: MOD });
    await db
      .insert(lockdownSnapshots)
      .values({ tenantId: TEST_TENANT_ID, guildId: GUILD, reason: "raid", triggeredBy: MOD });

    const metrics = await analytics.security({ days: 1 });
    expect(metrics.verificationFunnel).toEqual({
      started: 4,
      oauthCompleted: 1,
      completed: 1,
      expired: 1,
      revoked: 1,
    });
    expect(metrics.verificationByStatus).toEqual([
      { key: "pending", count: 1 },
      { key: "verified", count: 1 },
      { key: "quarantined", count: 1 },
    ]);
    expect(metrics.riskBands).toEqual([
      { key: "normal", count: 1 },
      { key: "additional_checks", count: 1 },
      { key: "containment", count: 1 },
    ]);
    expect(metrics.eventsBySeverity).toEqual([
      { key: "low", count: 1 },
      { key: "high", count: 1 },
      { key: "critical", count: 1 },
    ]);
    expect(metrics.eventsByType).toEqual([
      { key: "raid.detected", count: 2 },
      { key: "spam", count: 1 },
    ]);
    expect(metrics.raidsByType).toEqual([
      { key: "join_flood", count: 2 },
      { key: "mass_ban", count: 1 },
    ]);
    expect(metrics.activeQuarantines).toBe(1);
    expect(metrics.activeLockdowns).toBe(1);
  });
});

describe("community", () => {
  it("reports ticket throughput, economy and levels", async () => {
    await db.insert(tickets).values([
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "general",
        ownerDiscordId: ALICE,
        subject: "one",
        status: "closed",
        createdAt: new Date("2026-04-08T00:00:00Z"),
        closedAt: new Date("2026-04-08T06:00:00Z"),
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "general",
        ownerDiscordId: BOB,
        subject: "two",
        status: "closed",
        createdAt: new Date("2026-04-09T00:00:00Z"),
        closedAt: new Date("2026-04-09T12:00:00Z"),
      },
      {
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "ban_appeal",
        ownerDiscordId: CAROL,
        subject: "three",
        status: "open",
        createdAt: new Date("2026-04-09T00:00:00Z"),
      },
    ]);
    const account = first(
      await db
        .insert(economyAccounts)
        .values({ tenantId: TEST_TENANT_ID, discordId: ALICE, balance: 250 })
        .returning(),
    );
    await db.insert(economyTransactions).values([
      {
        tenantId: TEST_TENANT_ID,
        accountId: account.id,
        discordId: ALICE,
        type: "daily",
        amount: 250,
        balanceAfter: 250,
        idempotencyKey: "k1",
        createdBy: "system",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        accountId: account.id,
        discordId: ALICE,
        type: "shop_purchase",
        amount: -100,
        balanceAfter: 150,
        idempotencyKey: "k2",
        createdBy: ALICE,
        createdAt: RECENT,
      },
    ]);
    await db.insert(levelProfiles).values([
      { tenantId: TEST_TENANT_ID, discordId: ALICE, xp: 500, level: 4 },
      { tenantId: TEST_TENANT_ID, discordId: BOB, xp: 100, level: 1 },
    ]);

    const metrics = await analytics.community({ days: 7 });
    expect(metrics.tickets.opened).toBe(3);
    expect(metrics.tickets.closed).toBe(2);
    expect(metrics.tickets.openNow).toBe(1);
    expect(metrics.tickets.byType).toEqual([
      { key: "general", count: 2 },
      { key: "ban_appeal", count: 1 },
    ]);
    // (6 h + 12 h) / 2
    expect(metrics.tickets.averageResolutionHours).toBe(9);
    expect(metrics.economy).toEqual({
      accounts: 1,
      supply: 250,
      transactionsByType: [
        { key: "daily", count: 1 },
        { key: "shop_purchase", count: 1 },
      ],
      volume: 350,
    });
    expect(metrics.levels).toEqual({ profiles: 2, totalXp: 600, averageLevel: 2.5, highestLevel: 4 });
  });

  it("has no average resolution time without closed tickets", async () => {
    const metrics = await analytics.community({ days: 7 });
    expect(metrics.tickets.averageResolutionHours).toBeNull();
  });
});

describe("minecraft", () => {
  it("combines uptime aggregates with incidents", async () => {
    const smp = await seedServer({ lastCheckAt: NOW });
    const creative = await seedServer({
      name: "Creative",
      edition: "bedrock",
      address: "mc.example",
      port: 19132,
      status: "offline",
    });
    await seedServer({ name: "Retired", address: "old.example", status: "unknown", enabled: false });
    await db.insert(uptimeAggregates).values([
      {
        tenantId: TEST_TENANT_ID,
        serverId: smp.id,
        granularity: "daily",
        bucketStart: new Date("2026-04-08T00:00:00Z"),
        totalChecks: 100,
        successfulChecks: 99,
        uptimePercent: 99,
        avgLatencyMs: 40,
        downtimeSeconds: 60,
      },
      {
        tenantId: TEST_TENANT_ID,
        serverId: smp.id,
        granularity: "daily",
        bucketStart: new Date("2026-04-09T00:00:00Z"),
        totalChecks: 100,
        successfulChecks: 97,
        uptimePercent: 97,
        avgLatencyMs: 60,
        downtimeSeconds: 180,
      },
      {
        tenantId: TEST_TENANT_ID,
        serverId: smp.id,
        granularity: "hourly",
        bucketStart: new Date("2026-04-09T00:00:00Z"),
        totalChecks: 4,
        successfulChecks: 0,
        uptimePercent: 0,
        downtimeSeconds: 3600,
      },
      {
        tenantId: TEST_TENANT_ID,
        serverId: creative.id,
        granularity: "daily",
        bucketStart: new Date("2026-04-09T00:00:00Z"),
        totalChecks: 10,
        successfulChecks: 5,
        uptimePercent: 50,
        downtimeSeconds: 43200,
      },
    ]);
    await db.insert(serverIncidents).values([
      {
        tenantId: TEST_TENANT_ID,
        serverId: smp.id,
        status: "resolved",
        startedAt: new Date("2026-04-09T00:00:00Z"),
        detectedAt: NOW,
        resolvedAt: NOW,
      },
      {
        tenantId: TEST_TENANT_ID,
        serverId: creative.id,
        status: "open",
        startedAt: new Date("2026-04-09T00:00:00Z"),
        detectedAt: NOW,
      },
    ]);

    const metrics = await analytics.minecraft({ days: 7 });
    expect(metrics.servers).toHaveLength(2);
    const smpRow = metrics.servers.find((row) => row.name === "SMP");
    expect(smpRow).toMatchObject({
      status: "online",
      uptimePercent: 98,
      averageLatencyMs: 50,
      incidents: 1,
      downtimeSeconds: 240,
    });
    expect(smpRow?.lastCheckAt).toBe(NOW.toISOString());
    expect(metrics.servers.find((row) => row.name === "Creative")).toMatchObject({
      status: "offline",
      uptimePercent: 50,
      incidents: 1,
    });
    expect(metrics.totals).toEqual({
      servers: 2,
      online: 1,
      offline: 1,
      unknown: 0,
      openIncidents: 1,
      averageUptimePercent: 74,
    });
  });
});

describe("activity", () => {
  it("fills gaps with zeros", async () => {
    await seedCase({ createdAt: new Date("2026-04-08T10:00:00Z") });
    await seedCase({ createdAt: new Date("2026-04-08T23:00:00Z") });
    await db
      .insert(tickets)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "general",
        ownerDiscordId: ALICE,
        subject: "x",
        createdAt: new Date("2026-04-10T01:00:00Z"),
      });
    await db
      .insert(securityEvents)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "spam",
        severity: "low",
        description: "x",
        createdAt: new Date("2026-04-09T05:00:00Z"),
      });

    const activity = await analytics.activity({ from: "2026-04-08T00:00:00Z", to: "2026-04-11T00:00:00Z" });
    expect(activity.granularity).toBe("day");
    expect(activity.buckets).toEqual([
      "2026-04-08T00:00:00.000Z",
      "2026-04-09T00:00:00.000Z",
      "2026-04-10T00:00:00.000Z",
    ]);
    expect(activity.series.moderationCases).toEqual([2, 0, 0]);
    expect(activity.series.tickets).toEqual([0, 0, 1]);
    expect(activity.series.verifications).toEqual([0, 0, 0]);
    expect(activity.series.securityEvents).toEqual([0, 1, 0]);

    const hourly = await analytics.activity(
      { from: "2026-04-08T09:30:00Z", to: "2026-04-08T12:30:00Z" },
      "hour",
    );
    expect(hourly.buckets).toEqual([
      "2026-04-08T09:00:00.000Z",
      "2026-04-08T10:00:00.000Z",
      "2026-04-08T11:00:00.000Z",
      "2026-04-08T12:00:00.000Z",
    ]);
    expect(hourly.series.moderationCases).toEqual([0, 1, 0, 0]);
    await expect(analytics.activity({}, "minute" as "day")).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("operations", () => {
  it("counts notification and audit activity", async () => {
    await db.insert(notificationDeliveries).values([
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n1",
        kind: "test",
        channelId: GUILD,
        status: "sent",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n2",
        kind: "test",
        channelId: GUILD,
        status: "sent",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        dedupeKey: "n3",
        kind: "test",
        channelId: GUILD,
        status: "failed",
        createdAt: RECENT,
      },
    ]);
    await db.insert(auditLogs).values([
      {
        tenantId: TEST_TENANT_ID,
        actorId: MOD,
        actorType: "discord_user",
        action: "moderation.warn",
        result: "success",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        actorId: MOD,
        actorType: "discord_user",
        action: "moderation.warn",
        result: "failure",
        createdAt: RECENT,
      },
      {
        tenantId: TEST_TENANT_ID,
        actorId: "system",
        actorType: "system",
        action: "minecraft.check",
        result: "success",
        createdAt: RECENT,
      },
    ]);
    const metrics = await analytics.operations({ days: 1 });
    expect(metrics.notificationsByStatus).toEqual([
      { key: "sent", count: 2 },
      { key: "failed", count: 1 },
    ]);
    expect(metrics.auditActions).toEqual([
      { key: "moderation.warn", count: 2 },
      { key: "minecraft.check", count: 1 },
    ]);
    expect(metrics.auditFailures).toBe(1);
  });
});

describe("cache", () => {
  it("reuses a result for the cache lifetime", async () => {
    const cached = new AnalyticsService(db, { now: () => NOW, cacheTtlMs: 60_000 });
    const first = await cached.overview();
    await db
      .insert(tickets)
      .values({
        tenantId: TEST_TENANT_ID,
        guildId: GUILD,
        type: "general",
        ownerDiscordId: ALICE,
        subject: "new",
        createdAt: RECENT,
      });
    const second = await cached.overview();
    expect(second.community.ticketsOpened).toBe(first.community.ticketsOpened);
    cached.clearCache();
    expect((await cached.overview()).community.ticketsOpened).toBe(first.community.ticketsOpened + 1);
  });
});
