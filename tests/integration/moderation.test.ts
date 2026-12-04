import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  SettingsRepository,
  appeals,
  auditLogs,
  createAutomodRule,
  moderationCases,
  punishments,
  warnings,
  type Database,
} from "@guardian/database";
import { AutomodService, ModerationService } from "@guardian/moderation";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { AuthorizationService, bootstrapOwner } from "@guardian/permissions";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  createLogger,
} from "@guardian/shared";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ADMIN = "200000000000000002";
const HEAD_MOD = "350000000000000035";
const MOD = "300000000000000003";
const MEMBER = "500000000000000005";
const OTHER = "500000000000000006";
const GUILD = "900000000000000001";
const MOD_LOG = "920000000000000001";

const logger = createLogger({ service: "moderation-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let moderation: ModerationService;
let automod: AutomodService;
let authz: AuthorizationService;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
  discord.addChannel({ id: MOD_LOG, name: "mod-log", type: 0 });
  discord.addChannel({ id: "920000000000000002", name: "general", type: 0 });
  authz = new AuthorizationService(db, OWNER, { cacheTtlMs: 0 });
  await authz.assignRole({ discordId: ADMIN, role: "ADMINISTRATOR", assignedBy: OWNER });
  await authz.assignRole({ discordId: HEAD_MOD, role: "HEAD_MODERATOR", assignedBy: OWNER });
  await authz.assignRole({ discordId: MOD, role: "MODERATOR", assignedBy: OWNER });

  const settings = new SettingsRepository(db, 0);
  moderation = new ModerationService({
    db,
    discord,
    settings,
    dispatcher: new NotificationRouter({
      db,
      notifications: new NotificationService(db, discord, logger),
      logger,
    }),
    authz,
    logger,
    ownerDiscordId: OWNER,
    guildId: GUILD,
  });
  await moderation.updateConfig({ modLogChannelId: MOD_LOG }, OWNER);
  const bot = await discord.getBotUser();
  automod = new AutomodService(
    db,
    discord,
    moderation,
    logger,
    (discordId) => authz.isTenantOwner(discordId),
    GUILD,
    async (discordId) => (await authz.getHighestRank(discordId)) > 0,
    bot.id,
  );
});

describe("warnings", () => {
  it("creates a case, a warning and an audit entry in one transaction", async () => {
    const result = await moderation.warn({
      targetId: MEMBER,
      moderatorId: MOD,
      reason: "Spamming links",
      severity: "moderate",
    });
    expect(result.moderationCase.caseNumber).toBe(1);
    expect(result.moderationCase.action).toBe("warn");
    expect(result.warning.points).toBe(2);
    expect(result.activePoints).toBe(2);

    const rows = await db.select().from(warnings).where(eq(warnings.targetDiscordId, MEMBER));
    expect(rows).toHaveLength(1);
    const audit = await db.query.auditLogs.findFirst({ where: eq(auditLogs.action, "moderation.warn") });
    expect(audit?.actorId).toBe(MOD);
    // The member is told, and the mod log channel receives the case.
    expect(discord.dms.some((dm) => dm.userId === MEMBER)).toBe(true);
    expect(discord.messages.some((message) => message.channelId === MOD_LOG)).toBe(true);
  });

  it("rejects a short or empty reason", async () => {
    await expect(moderation.warn({ targetId: MEMBER, moderatorId: MOD, reason: "ok" })).rejects.toThrow(
      ValidationError,
    );
    await expect(moderation.warn({ targetId: MEMBER, moderatorId: MOD, reason: "   " })).rejects.toThrow(
      ValidationError,
    );
  });

  it("sums active warning points and can remove a warning", async () => {
    const first = await moderation.warn({
      targetId: MEMBER,
      moderatorId: MOD,
      reason: "First issue",
      severity: "severe",
    });
    await moderation.warn({ targetId: MEMBER, moderatorId: MOD, reason: "Second issue" });
    expect(await db.select().from(warnings).where(eq(warnings.active, true))).toHaveLength(2);

    await moderation.removeWarning({
      warningId: first.warning.id,
      actorId: HEAD_MOD,
      reason: "Issued in error",
    });
    const remaining = await moderation.listWarnings(MEMBER);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.active).toBe(true);
  });
});

describe("punishments", () => {
  it("times out a member and records the punishment", async () => {
    const created = await moderation.timeout({
      targetId: MEMBER,
      moderatorId: MOD,
      reason: "Cool down",
      durationSeconds: 600,
    });
    expect(created.action).toBe("timeout");
    expect(discord.timeouts.get(MEMBER)).toBeInstanceOf(Date);
    const punishment = await db.query.punishments.findFirst({
      where: eq(punishments.targetDiscordId, MEMBER),
    });
    expect(punishment?.type).toBe("timeout");
    expect(punishment?.status).toBe("active");
  });

  it("rejects an out-of-range timeout duration", async () => {
    await expect(
      moderation.timeout({ targetId: MEMBER, moderatorId: MOD, reason: "Too short", durationSeconds: 5 }),
    ).rejects.toThrow(ValidationError);
    await expect(
      moderation.timeout({
        targetId: MEMBER,
        moderatorId: MOD,
        reason: "Too long",
        durationSeconds: 30 * 86_400,
      }),
    ).rejects.toThrow(ValidationError);
    expect(discord.callsTo("timeoutMember")).toHaveLength(0);
  });

  it("undoes the Discord timeout when the case cannot be recorded", async () => {
    const failing = new Error("database unavailable");
    const original = db.transaction.bind(db);
    // Force the transaction to fail once.
    (db as unknown as { transaction: unknown }).transaction = async () => {
      throw failing;
    };
    await expect(
      moderation.timeout({ targetId: MEMBER, moderatorId: MOD, reason: "Will fail", durationSeconds: 600 }),
    ).rejects.toThrow(failing);
    (db as unknown as { transaction: unknown }).transaction = original;
    expect(discord.callsTo("clearTimeout").some((call) => call.args[0] === MEMBER)).toBe(true);
  });

  it("bans, refuses a second ban and unbans", async () => {
    const ban = await moderation.ban({
      targetId: MEMBER,
      moderatorId: HEAD_MOD,
      reason: "Severe violation",
      deleteMessageSeconds: 3600,
    });
    expect(ban.action).toBe("ban");
    expect(discord.bans.has(MEMBER)).toBe(true);
    expect(discord.callsTo("banMember")[0]?.args[2]).toBe(3600);

    await expect(
      moderation.ban({ targetId: MEMBER, moderatorId: HEAD_MOD, reason: "Again" }),
    ).rejects.toThrow(ConflictError);

    const unban = await moderation.unban({
      targetId: MEMBER,
      moderatorId: HEAD_MOD,
      reason: "Appeal accepted",
    });
    expect(unban.action).toBe("unban");
    expect(discord.bans.has(MEMBER)).toBe(false);
    const punishment = await db.query.punishments.findFirst({ where: eq(punishments.type, "ban") });
    expect(punishment?.status).toBe("revoked");
    await expect(
      moderation.unban({ targetId: MEMBER, moderatorId: HEAD_MOD, reason: "Again" }),
    ).rejects.toThrow(NotFoundError);
  });

  it("kicks a member", async () => {
    discord.addMember({
      user: { id: MEMBER, username: "m", globalName: null, discriminator: null, avatarUrl: null, bot: false },
      nick: null,
      roleIds: [],
      joinedAt: null,
      communicationDisabledUntil: null,
      pending: false,
    });
    const created = await moderation.kick({ targetId: MEMBER, moderatorId: MOD, reason: "Rule violation" });
    expect(created.action).toBe("kick");
    expect(discord.callsTo("kickMember")).toHaveLength(1);
  });
});

describe("protection rules", () => {
  it("never lets anyone punish the owner", async () => {
    for (const action of [
      () => moderation.warn({ targetId: OWNER, moderatorId: ADMIN, reason: "test" }),
      () => moderation.timeout({ targetId: OWNER, moderatorId: ADMIN, reason: "test", durationSeconds: 600 }),
      () => moderation.kick({ targetId: OWNER, moderatorId: ADMIN, reason: "test" }),
      () => moderation.ban({ targetId: OWNER, moderatorId: ADMIN, reason: "test" }),
    ]) {
      await expect(action()).rejects.toThrow(/owner/);
    }
    expect(discord.callsTo("banMember")).toHaveLength(0);
    expect(discord.callsTo("kickMember")).toHaveLength(0);
  });

  it("enforces role rank and self-moderation", async () => {
    await expect(moderation.warn({ targetId: ADMIN, moderatorId: MOD, reason: "test" })).rejects.toThrow(
      ForbiddenError,
    );
    await expect(moderation.warn({ targetId: MOD, moderatorId: MOD, reason: "test" })).rejects.toThrow(
      /your own account/,
    );
    await expect(
      moderation.warn({ targetId: HEAD_MOD, moderatorId: ADMIN, reason: "test" }),
    ).resolves.toBeDefined();
  });
});

describe("channel actions and notes", () => {
  it("purges messages and records the count", async () => {
    const channelId = "920000000000000002";
    discord.getChannelMessages = async () => [
      {
        id: "1",
        channelId,
        authorId: MEMBER,
        content: "a",
        createdAt: new Date().toISOString(),
        attachments: [],
      },
      {
        id: "2",
        channelId,
        authorId: OTHER,
        content: "b",
        createdAt: new Date().toISOString(),
        attachments: [],
      },
    ];
    const result = await moderation.purge({
      channelId,
      moderatorId: MOD,
      count: 10,
      reason: "Cleaning spam",
    });
    expect(result.deleted).toBe(2);
    expect(result.moderationCase.action).toBe("purge");
  });

  it("caps purge size and sets slowmode", async () => {
    const channelId = "920000000000000002";
    await expect(
      moderation.purge({ channelId, moderatorId: MOD, count: 500, reason: "Too many" }),
    ).rejects.toThrow(ValidationError);
    const slow = await moderation.slowmode({ channelId, moderatorId: MOD, seconds: 30, reason: "Raid" });
    expect(slow.action).toBe("slowmode");
    expect(discord.callsTo("setChannelSlowmode")[0]?.args[1]).toBe(30);
  });

  it("stores a staff note without notifying the member", async () => {
    await moderation.note({ targetId: MEMBER, moderatorId: MOD, reason: "Watch this account" });
    expect(discord.dms).toHaveLength(0);
    const cases = await db.select().from(moderationCases).where(eq(moderationCases.action, "note"));
    expect(cases).toHaveLength(1);
  });
});

describe("cases and appeals", () => {
  it("edits and soft-deletes a case with an audit trail", async () => {
    const created = await moderation.warn({ targetId: MEMBER, moderatorId: MOD, reason: "Original reason" });
    const edited = await moderation.editCaseReason({
      caseId: created.moderationCase.id,
      actorId: HEAD_MOD,
      reason: "Corrected reason",
    });
    expect(edited.reason).toBe("Corrected reason");

    await moderation.deleteCase({ caseId: created.moderationCase.id, actorId: ADMIN, reason: "Duplicate" });
    await expect(moderation.getCase(created.moderationCase.id)).rejects.toThrow(NotFoundError);
    // The row is kept for the audit trail.
    const row = await db.query.moderationCases.findFirst({
      where: eq(moderationCases.id, created.moderationCase.id),
    });
    expect(row?.deletedAt).toBeInstanceOf(Date);
    const actions = (await db.select().from(auditLogs)).map((entry) => entry.action);
    expect(actions).toContain("moderation.case_edited");
    expect(actions).toContain("moderation.case_deleted");
  });

  it("lets the punished member appeal a ban and lifts it on approval", async () => {
    const ban = await moderation.ban({ targetId: MEMBER, moderatorId: HEAD_MOD, reason: "Severe violation" });
    const { appealId } = await moderation.submitAppeal({
      caseId: ban.id,
      submittedBy: MEMBER,
      reason: "I was hacked, I changed my password",
    });
    const pending = await db.query.appeals.findFirst({ where: eq(appeals.id, appealId) });
    expect(pending?.status).toBe("pending");

    const decided = await moderation.reviewAppeal({
      appealId,
      reviewerId: ADMIN,
      decision: "approved",
      notes: "Evidence supports the claim",
    });
    expect(decided.appealStatus).toBe("approved");
    expect(discord.bans.has(MEMBER)).toBe(false);
    const punishment = await db.query.punishments.findFirst({ where: eq(punishments.type, "ban") });
    expect(punishment?.status).toBe("revoked");
  });

  it("only lets the member the case is against appeal it", async () => {
    const ban = await moderation.ban({ targetId: MEMBER, moderatorId: HEAD_MOD, reason: "Severe violation" });
    await expect(
      moderation.submitAppeal({ caseId: ban.id, submittedBy: OTHER, reason: "Not mine" }),
    ).rejects.toThrow(ForbiddenError);
  });

  it("refuses to decide an appeal twice", async () => {
    const ban = await moderation.ban({ targetId: MEMBER, moderatorId: HEAD_MOD, reason: "Severe violation" });
    const { appealId } = await moderation.submitAppeal({
      caseId: ban.id,
      submittedBy: MEMBER,
      reason: "Please reconsider",
    });
    await moderation.reviewAppeal({
      appealId,
      reviewerId: ADMIN,
      decision: "denied",
      notes: "No new evidence",
    });
    await expect(
      moderation.reviewAppeal({
        appealId,
        reviewerId: ADMIN,
        decision: "approved",
        notes: "Changed my mind",
      }),
    ).rejects.toThrow(ConflictError);
  });
});

describe("automod", () => {
  const message = {
    messageId: "message-1",
    channelId: "920000000000000002",
    authorId: MEMBER,
    content: "join discord.gg/abcdef",
    attachmentNames: [],
    roleIds: [],
  };
  const inviteViolation = [{ code: "invite", label: "Discord invite", detail: "discord.gg/abcdef" }];

  it("does nothing without a matching rule", async () => {
    const outcome = await automod.handleMessage(message, inviteViolation);
    expect(outcome).toEqual({ ruleType: null, action: null, caseNumber: null, deleted: false });
    expect(discord.callsTo("deleteChannelMessage")).toHaveLength(0);
  });

  it("deletes and warns according to the rule", async () => {
    await createAutomodRule(db, {
      guildId: GUILD,
      name: "No invites",
      type: "invite",
      enabled: true,
      config: {},
      action: "warn",
    });
    const outcome = await automod.handleMessage(message, inviteViolation);
    expect(outcome).toMatchObject({ ruleType: "invite", action: "warn", deleted: true });
    expect(outcome.caseNumber).toBe(1);
    const created = await db.query.moderationCases.findFirst();
    expect(created?.source).toBe("automod");
    // The case is attributed to the bot account; the audit log records the system actor.
    expect(created?.moderatorDiscordId).toBe("999999999999999999");
    const audit = await db.query.auditLogs.findFirst({ where: eq(auditLogs.action, "moderation.warn") });
    expect(audit?.actorId).toBe("system:automod");
    expect(audit?.actorType).toBe("system");
  });

  it("never bans automatically", async () => {
    await createAutomodRule(db, {
      guildId: GUILD,
      name: "No invites",
      type: "invite",
      enabled: true,
      config: {},
      action: "kick",
    });
    const outcome = await automod.handleMessage(message, inviteViolation);
    expect(outcome.action).toBe("kick");
    expect(discord.callsTo("banMember")).toHaveLength(0);
  });

  it("skips the owner, staff, exempt roles and exempt channels", async () => {
    await createAutomodRule(db, {
      guildId: GUILD,
      name: "No invites",
      type: "invite",
      enabled: true,
      config: {},
      action: "warn",
    });
    expect((await automod.handleMessage({ ...message, authorId: OWNER }, inviteViolation)).action).toBeNull();
    expect((await automod.handleMessage({ ...message, authorId: MOD }, inviteViolation)).action).toBeNull();
    const exemptRole = "910000000000000009";
    await moderation.updateConfig(
      { modLogChannelId: MOD_LOG, automod: { exemptRoleIds: [exemptRole] } },
      OWNER,
    );
    expect(
      (await automod.handleMessage({ ...message, roleIds: [exemptRole] }, inviteViolation)).action,
    ).toBeNull();
    expect(discord.callsTo("deleteChannelMessage")).toHaveLength(0);
    await moderation.updateConfig(
      { modLogChannelId: MOD_LOG, automod: { exemptChannelIds: [message.channelId] } },
      OWNER,
    );
    expect((await automod.handleMessage(message, inviteViolation)).action).toBeNull();
  });

  it("applies the most severe matching rule once per message", async () => {
    await createAutomodRule(db, {
      guildId: GUILD,
      name: "Log spam",
      type: "spam",
      enabled: true,
      config: {},
      action: "log_only",
    });
    await createAutomodRule(db, {
      guildId: GUILD,
      name: "No invites",
      type: "invite",
      enabled: true,
      config: {},
      action: "timeout",
      timeoutSeconds: 300,
    });
    const outcome = await automod.handleMessage(message, [
      ...inviteViolation,
      { code: "flood", label: "Message flood", detail: "6 messages in 8s" },
    ]);
    expect(outcome.action).toBe("timeout");
    const cases = await db.select().from(moderationCases);
    expect(cases).toHaveLength(1);
  });
});
