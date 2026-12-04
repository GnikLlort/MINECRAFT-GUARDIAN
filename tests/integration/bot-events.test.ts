import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  auditLogs,
  createAutomodRule,
  lockdownSnapshots,
  levelProfiles,
  memberVerification,
  moderationCases,
  raidIncidents,
  starboardEntries,
  ticketMessages,
  type Database,
} from "@guardian/database";
import { CommunityConfigSchema } from "@guardian/community";
import { bootstrapOwner } from "@guardian/permissions";
import { createLogger } from "@guardian/shared";
import { wasKicked } from "../../apps/bot/src/client.js";
import { createBotContext, type BotContext } from "../../apps/bot/src/context.js";
import { createEventHandlers, type EventHandlers, type GuildMessageEvent } from "../../apps/bot/src/events.js";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const MOD = "300000000000000003";
const GUILD = "900000000000000001";
const MOD_LOG = "920000000000000001";
const GENERAL = "920000000000000002";
const BOT = "999999999999999999";
const NEW_MEMBER_ROLE = "910000000000000001";

const logger = createLogger({ service: "bot-events-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let ctx: BotContext;
let handlers: EventHandlers;
let memberCounter = 0;

/** Every join uses a fresh account so per-member rate limits never interfere. */
function nextMember(): string {
  memberCounter += 1;
  return `500000000000${String(memberCounter).padStart(5, "0")}`;
}

function join(userId = nextMember(), overrides: Partial<Parameters<EventHandlers["memberJoin"]>[0]> = {}) {
  const now = new Date();
  return handlers.memberJoin({
    userId,
    username: `player${userId.slice(-4)}`,
    globalName: null,
    avatarUrl: null,
    hasCustomAvatar: true,
    accountCreatedAt: new Date(now.getTime() - 730 * 86_400_000),
    joinedAt: now,
    isBot: false,
    ...overrides,
  });
}

function message(overrides: Partial<GuildMessageEvent> = {}): GuildMessageEvent {
  memberCounter += 1;
  return {
    messageId: `700000000000${String(memberCounter).padStart(5, "0")}`,
    channelId: GENERAL,
    authorId: nextMember(),
    authorIsBot: false,
    content: "hello everyone",
    attachments: [],
    roleIds: [],
    ...overrides,
  };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });
  discord = new FakeDiscordGateway({ id: GUILD, name: "Test Guild", ownerId: OWNER, memberCount: 5, iconUrl: null });
  discord.addChannel({ id: MOD_LOG, name: "mod-log", type: 0 });
  discord.addChannel({ id: GENERAL, name: "general", type: 0 });
  ctx = await createBotContext({
    db,
    discord,
    logger,
    guildId: GUILD,
    ownerDiscordId: OWNER,
    publicBaseUrl: "https://guardian.example.com",
    expectedHostname: "guardian.example.com",
    turnstileSecretKey: "",
    botUserId: BOT,
    messageContentIntent: true,
  });
  await ctx.authz.assignRole({ discordId: MOD, role: "MODERATOR", assignedBy: OWNER });
  handlers = createEventHandlers(ctx);
});

describe("star reactions", () => {
  const reaction = (overrides: Partial<Parameters<EventHandlers["reactionAdd"]>[0]> = {}) => ({
    messageId: "700000000000000001",
    channelId: GENERAL,
    authorId: nextMember(),
    content: "look at this base",
    emoji: "⭐",
    stars: 3,
    userId: nextMember(),
    userIsBot: false,
    ...overrides,
  });

  it("posts to the starboard once the threshold is reached", async () => {
    // Disabled by default: nothing is recorded.
    await handlers.reactionAdd(reaction());
    expect(await db.select().from(starboardEntries)).toHaveLength(0);

    const configure = (channelId: string | null): Promise<unknown> =>
      ctx.settings.set("community.config", { starboard: { enabled: true, channelId, threshold: 3, emoji: "⭐" } }, CommunityConfigSchema, OWNER);
    await configure(null);
    const event = reaction();
    await handlers.reactionAdd(event);
    const rows = await db.select().from(starboardEntries);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sourceMessageId).toBe(event.messageId);
    // No channel is configured, so the notification is dropped rather than guessed.
    expect(discord.messages).toHaveLength(0);

    await configure(GENERAL);
    await handlers.reactionAdd({ ...event, stars: 4 });
    expect(discord.messages.filter((entry) => entry.channelId === GENERAL)).toHaveLength(1);
    // The same message is announced once however often the count changes.
    await handlers.reactionAdd({ ...event, stars: 5 });
    expect(discord.messages.filter((entry) => entry.channelId === GENERAL)).toHaveLength(1);
  });

  it("ignores other emoji, bots and self-stars", async () => {
    await ctx.settings.set("community.config", { starboard: { enabled: true, channelId: GENERAL, threshold: 1, emoji: "⭐" } }, CommunityConfigSchema, OWNER);
    await handlers.reactionAdd(reaction({ emoji: "👍" }));
    await handlers.reactionAdd(reaction({ userIsBot: true }));
    const author = nextMember();
    await handlers.reactionAdd(reaction({ authorId: author, userId: author }));
    expect(await db.select().from(starboardEntries)).toHaveLength(0);
  });
});

describe("member joins", () => {
  it("sends a verification link and records the member", async () => {
    const userId = nextMember();
    const outcome = await join(userId);
    expect(outcome).toEqual({ raid: "none", verification: "verification_required" });
    expect(discord.dms).toHaveLength(1);
    expect(discord.dms[0]?.userId).toBe(userId);
    expect(JSON.stringify(discord.dms[0]?.payload)).toContain("https://guardian.example.com/verify/");
    const [record] = await db.select().from(memberVerification).where(eq(memberVerification.discordId, userId));
    expect(record?.status).toBe("pending");
    expect(await db.select().from(raidIncidents)).toHaveLength(0);
  });

  it("ignores bots", async () => {
    const outcome = await join(nextMember(), { isBot: true });
    expect(outcome).toEqual({ raid: "none", verification: "bot" });
    expect(discord.dms).toHaveLength(0);
  });

  it("opens one incident for a join flood and alerts once per cooldown", async () => {
    await ctx.security.update(
      "raid",
      { joinWarningCount: 3, joinWarningWindowSeconds: 60, alertChannelId: MOD_LOG, alertCooldownSeconds: 300 },
      OWNER,
    );
    await ctx.refreshConfig();

    expect((await join()).raid).toBe("none");
    expect((await join()).raid).toBe("none");
    expect((await join()).raid).toBe("warning");

    const [incident] = await db.select().from(raidIncidents);
    expect(incident).toMatchObject({ type: "join_flood", severity: "medium", status: "active", detectedBy: "system:raid" });
    expect(incident?.metrics).toMatchObject({ count: 3, windowSeconds: 60 });
    expect((incident?.metrics.subjectIds as string[]).length).toBe(3);
    const alerts = discord.messages.filter((entry) => entry.payload.embeds?.[0]?.title === "Join flood detected");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.channelId).toBe(MOD_LOG);
    // The join that triggered the alert is still verified.
    expect(discord.dms).toHaveLength(3);

    // More joins extend the same incident and do not re-alert.
    expect((await join()).raid).toBe("warning");
    expect(await db.select().from(raidIncidents)).toHaveLength(1);
    const [extended] = await db.select().from(raidIncidents);
    expect((extended?.metrics.subjectIds as string[]).length).toBe(4);
    expect(discord.messages.filter((entry) => entry.payload.embeds?.[0]?.title === "Join flood detected")).toHaveLength(1);
  });

  it("activates lockdown automatically at the lockdown threshold", async () => {
    await ctx.security.update(
      "raid",
      {
        joinWarningCount: 2,
        joinWarningWindowSeconds: 60,
        joinLockdownCount: 3,
        joinLockdownWindowSeconds: 60,
        autoLockdown: true,
        alertChannelId: MOD_LOG,
      },
      OWNER,
    );
    await ctx.security.update("verification", { newMemberRoleId: NEW_MEMBER_ROLE }, OWNER);
    await ctx.refreshConfig();

    expect((await join()).raid).toBe("none");
    expect((await join()).raid).toBe("warning");
    expect((await join()).raid).toBe("lockdown_candidate");

    const [snapshot] = await db.select().from(lockdownSnapshots);
    expect(snapshot?.status).toBe("active");
    expect(snapshot?.triggeredBy).toBe("system:raid");
    const [incident] = await db.select().from(raidIncidents);
    expect(incident).toMatchObject({ severity: "critical", actionsTaken: ["lockdown"] });
    const audit = await db.query.auditLogs.findFirst({ where: (table, { eq: equals }) => equals(table.action, "security.lockdown.activated") });
    expect(audit?.actorId).toBe("system:raid");

    // A second candidate does not create a second lockdown.
    expect((await join()).raid).toBe("lockdown_candidate");
    expect(await db.select().from(lockdownSnapshots)).toHaveLength(1);
  });

  it("still verifies the member when raid bookkeeping fails", async () => {
    await ctx.security.update(
      "raid",
      { joinWarningCount: 2, joinLockdownCount: 2, joinWarningWindowSeconds: 60, joinLockdownWindowSeconds: 60, autoLockdown: true },
      OWNER,
    );
    await ctx.refreshConfig();
    discord.failures.set("getChannels", new Error("Discord is down"));

    expect((await join()).raid).toBe("none");
    const outcome = await join();
    expect(outcome).toEqual({ raid: "lockdown_candidate", verification: "verification_required" });
    expect(await db.select().from(lockdownSnapshots)).toHaveLength(0);
  });
});

describe("messages", () => {
  it("deletes spam through automod and awards no XP for it", async () => {
    await createAutomodRule(db, { guildId: GUILD, name: "No spam", type: "spam", enabled: true, config: {}, action: "warn" });
    await ctx.security.update("spam", { flood: { maxMessages: 2, windowSeconds: 60 } }, OWNER);
    await ctx.refreshConfig();

    const author = nextMember();
    const first = await handlers.message(message({ authorId: author, content: "first message" }));
    expect(first).toEqual({ deleted: false, violations: [], levelUp: null });

    const second = await handlers.message(message({ authorId: author, content: "second message" }));
    expect(second).toEqual({ deleted: true, violations: ["flood"], levelUp: null });
    expect(discord.callsTo("deleteChannelMessage")).toHaveLength(1);
    const [moderationCase] = await db.select().from(moderationCases);
    expect(moderationCase).toMatchObject({ source: "automod", action: "warn", targetDiscordId: author });
    // The first, clean message earned XP; the deleted one did not.
    const [profile] = await db.select().from(levelProfiles);
    expect(profile).toMatchObject({ discordId: author, messageCount: 1 });
  });

  it("never analyses content without the message content intent", async () => {
    await createAutomodRule(db, { guildId: GUILD, name: "No spam", type: "spam", enabled: true, config: {}, action: "delete" });
    await ctx.security.update("spam", { flood: { maxMessages: 2, windowSeconds: 60 } }, OWNER);
    await ctx.refreshConfig();
    ctx.messageContentIntent = false;

    const author = nextMember();
    await handlers.message(message({ authorId: author, content: "first message" }));
    const second = await handlers.message(message({ authorId: author, content: "second message" }));
    expect(second.deleted).toBe(false);
    expect(discord.callsTo("deleteChannelMessage")).toHaveLength(0);
  });

  it("awards XP once per cooldown and ignores bots", async () => {
    const author = nextMember();
    await handlers.message(message({ authorId: author }));
    const [profile] = await db.select().from(levelProfiles);
    expect(profile).toMatchObject({ discordId: author, messageCount: 1 });
    expect(profile?.xp).toBeGreaterThanOrEqual(15);

    // Inside the cooldown the message counts but earns nothing.
    await handlers.message(message({ authorId: author }));
    const [again] = await db.select().from(levelProfiles);
    expect(again).toMatchObject({ messageCount: 2, xp: profile?.xp });

    await handlers.message(message({ authorId: BOT }));
    await handlers.message(message({ authorIsBot: true }));
    expect(await db.select().from(levelProfiles)).toHaveLength(1);
  });

  it("records ticket messages and marks staff authors", async () => {
    const owner = nextMember();
    const ticket = await ctx.tickets.open({ ownerId: owner, type: "general", subject: "Need help", actorId: owner });
    const channelId = ticket.channelId ?? "";

    await handlers.message(message({ authorId: owner, channelId, content: "It crashes on start" }));
    await handlers.message(
      message({ authorId: MOD, channelId, content: "Which version?", attachments: [{ name: "log.txt", url: "https://cdn/log.txt" }] }),
    );
    const rows = await db.select().from(ticketMessages);
    expect(rows.map((row) => [row.authorDiscordId, row.authorIsStaff, row.content])).toEqual([
      [owner, false, "It crashes on start"],
      [MOD, true, "Which version?"],
    ]);
    expect(rows[1]?.attachments).toEqual([{ name: "log.txt", url: "https://cdn/log.txt" }]);
  });
});

describe("leaves, kicks and bans", () => {
  beforeEach(async () => {
    await ctx.security.update(
      "raid",
      {
        leaveWarningCount: 2,
        leaveWarningWindowSeconds: 60,
        banKickWarningCount: 2,
        banKickWindowSeconds: 60,
        alertChannelId: MOD_LOG,
      },
      OWNER,
    );
    await ctx.refreshConfig();
  });

  it("separates mass leaves from mass kicks", async () => {
    expect(await handlers.memberRemove({ userId: nextMember(), kicked: false })).toBe("none");
    expect(await handlers.memberRemove({ userId: nextMember(), kicked: false })).toBe("warning");
    expect(await handlers.memberRemove({ userId: nextMember(), kicked: true })).toBe("none");
    expect(await handlers.memberRemove({ userId: nextMember(), kicked: true })).toBe("warning");

    const incidents = await db.select().from(raidIncidents);
    expect(incidents.map((incident) => incident.type).sort()).toEqual(["mass_kick", "mass_leave"]);
    expect(discord.messages.map((entry) => entry.payload.embeds?.[0]?.title).sort()).toEqual([
      "Mass kick detected",
      "Mass leave detected",
    ]);
  });

  it("records mass bans", async () => {
    expect(await handlers.memberBan({ userId: nextMember() })).toBe("none");
    expect(await handlers.memberBan({ userId: nextMember() })).toBe("warning");
    const [incident] = await db.select().from(raidIncidents);
    expect(incident).toMatchObject({ type: "mass_ban", severity: "medium" });
  });

  it("recognises a recent kick in the audit log", async () => {
    const requested: unknown[] = [];
    discord.getAuditLogs = async (options) => {
      requested.push(options);
      return [
      {
        id: "1",
        actionType: 20,
        actorId: MOD,
        targetId: "500000000000000001",
        reason: null,
        changes: [],
        createdAt: new Date().toISOString(),
      },
      {
        id: "2",
        actionType: 20,
        actorId: MOD,
        targetId: "500000000000000002",
        reason: null,
        changes: [],
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      },
      ];
    };
    expect(await wasKicked(ctx, "500000000000000001")).toBe(true);
    expect(await wasKicked(ctx, "500000000000000002")).toBe(false);
    expect(await wasKicked(ctx, "500000000000000003")).toBe(false);
    expect(requested[0]).toEqual({ type: 20, limit: 10 });
  });
});

describe("audit trail", () => {
  it("attributes automated lockdown to the system, never to a member", async () => {
    await ctx.security.update("raid", { joinWarningCount: 2, joinLockdownCount: 2, autoLockdown: true }, OWNER);
    await ctx.refreshConfig();
    await join();
    await join();
    const entries = await db.select().from(auditLogs).where(eq(auditLogs.action, "security.lockdown.activated"));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.actorId).toBe("system:raid");
  });
});
