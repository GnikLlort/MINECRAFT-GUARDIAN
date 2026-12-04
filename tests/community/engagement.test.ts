import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  SettingsRepository,
  achievements,
  createRoleConfig,
  levelProfiles,
  pollVotes,
  type Database,
} from "@guardian/database";
import {
  CommunityConfigSchema,
  EconomyService,
  EngagementService,
  levelForXp,
  xpForLevel,
} from "@guardian/community";
import { ExternalServiceError, NotFoundError, ValidationError, createLogger } from "@guardian/shared";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { TEST_TENANT_ID, createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ALICE = "500000000000000005";
const BOB = "500000000000000006";
const GUILD = "900000000000000001";
const ROLE = "400000000000000004";
const GENERAL = "910000000000000002";
const ANNOUNCE = "910000000000000003";

const logger = createLogger({ service: "engagement-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let settings: SettingsRepository;
let economy: EconomyService;
let engagement: EngagementService;
let current: Date;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  current = new Date("2026-02-01T12:00:00.000Z");
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
  discord.addChannel({ id: GENERAL, name: "general", type: 0 });
  discord.addChannel({ id: ANNOUNCE, name: "announcements", type: 0 });
  settings = new SettingsRepository(db, 0);
  economy = new EconomyService({ db, discord, settings, logger, guildId: GUILD });
  engagement = new EngagementService({
    db,
    discord,
    settings,
    logger,
    guildId: GUILD,
    dispatcher: new NotificationRouter({
      db,
      notifications: new NotificationService(db, discord, logger),
      logger,
    }),
    now: () => current,
    onReward: async ({ discordId, amount, idempotencyKey, reason }) => {
      await economy.credit({
        discordId,
        amount,
        type: "reward",
        idempotencyKey,
        createdBy: "system:levels",
        reason,
      });
    },
  });
});

describe("level maths", () => {
  it("derives levels from XP", () => {
    expect(xpForLevel(0)).toBe(0);
    expect(xpForLevel(1)).toBe(50);
    expect(xpForLevel(10)).toBe(2750);
    expect(levelForXp(0)).toBe(0);
    expect(levelForXp(49)).toBe(0);
    expect(levelForXp(50)).toBe(1);
    expect(levelForXp(149)).toBe(1);
    expect(levelForXp(150)).toBe(2);
    for (const xp of [0, 49, 50, 123, 2750, 100_000]) {
      expect(levelForXp(xp)).toBe(levelForXp(xp));
      expect(xpForLevel(levelForXp(xp))).toBeLessThanOrEqual(xp);
      expect(xpForLevel(levelForXp(xp) + 1)).toBeGreaterThan(xp);
    }
  });
});

describe("message XP", () => {
  beforeEach(async () => {
    await settings.set(
      "community.config",
      {
        levels: {
          xpPerMessageMin: 25,
          xpPerMessageMax: 25,
          cooldownSeconds: 60,
          levelUpCoins: 100,
          announceChannelId: ANNOUNCE,
        },
      },
      CommunityConfigSchema,
      OWNER,
    );
  });

  it("awards XP outside the cooldown and counts every message", async () => {
    expect(await engagement.handleMessage(ALICE, false)).toBeNull();
    expect((await engagement.profile(ALICE))?.xp).toBe(25);

    // Inside the cooldown: no XP, but the message is still counted.
    current = new Date(current.getTime() + 30_000);
    expect(await engagement.handleMessage(ALICE, false)).toBeNull();
    const cooled = await engagement.profile(ALICE);
    expect(cooled?.xp).toBe(25);
    expect(cooled?.messageCount).toBe(2);
    expect(cooled?.lastXpAt?.toISOString()).toBe("2026-02-01T12:00:00.000Z");

    // After the cooldown the second XP grant reaches level 1 (50 XP).
    current = new Date(current.getTime() + 31_000);
    expect(await engagement.handleMessage(ALICE, false)).toEqual({ level: 1, reward: 100 });
    expect((await engagement.profile(ALICE))?.xp).toBe(50);
  });

  it("ignores bots and disabled levelling", async () => {
    expect(await engagement.handleMessage(ALICE, true)).toBeNull();
    expect(await engagement.profile(ALICE)).toBeNull();
    await settings.set("community.config", { levels: { enabled: false } }, CommunityConfigSchema, OWNER);
    expect(await engagement.handleMessage(ALICE, false)).toBeNull();
    expect(await engagement.profile(ALICE)).toBeNull();
  });

  it("pays the level-up reward and announces it", async () => {
    await engagement.handleMessage(ALICE, false);
    current = new Date(current.getTime() + 61_000);
    const result = await engagement.handleMessage(ALICE, false);
    expect(result).toEqual({ level: 1, reward: 100 });
    expect((await engagement.profile(ALICE))?.level).toBe(1);
    expect((await economy.balance(ALICE)).balance).toBe(100);
    expect(discord.messages.at(-1)?.channelId).toBe(ANNOUNCE);
    expect(discord.messages.at(-1)?.payload.content).toContain("<@500000000000000005>");
  });

  it("keeps the level-up when the reward payment fails", async () => {
    const failing = new EngagementService({
      db,
      discord,
      settings,
      logger,
      guildId: GUILD,
      dispatcher: new NotificationRouter({
        db,
        notifications: new NotificationService(db, discord, logger),
        logger,
      }),
      now: () => current,
      onReward: async () => {
        throw new ExternalServiceError("ledger down");
      },
    });
    await failing.handleMessage(ALICE, false);
    current = new Date(current.getTime() + 61_000);
    expect(await failing.handleMessage(ALICE, false)).toEqual({ level: 1, reward: 100 });
    expect((await failing.profile(ALICE))?.level).toBe(1);
  });

  it("repairs a level that drifted from the XP", async () => {
    await engagement.handleMessage(ALICE, false);
    await db.update(levelProfiles).set({ level: 7 }).where(eq(levelProfiles.discordId, ALICE));
    const repaired = await engagement.recalculateLevel(ALICE);
    expect(repaired?.level).toBe(0);
    expect(await engagement.recalculateLevel("500000000000000099")).toBeNull();
  });

  it("orders the leaderboard by XP", async () => {
    await engagement.handleMessage(ALICE, false);
    await engagement.handleMessage(BOB, false);
    await db.update(levelProfiles).set({ xp: 900 }).where(eq(levelProfiles.discordId, BOB));
    expect((await engagement.leaderboard()).map((row) => row.discordId)).toEqual([BOB, ALICE]);
  });
});

describe("achievements", () => {
  it("grants an achievement once with its coin and role rewards", async () => {
    const inserted = await db
      .insert(achievements)
      .values({
        tenantId: TEST_TENANT_ID,
        key: "first_message",
        name: "First words",
        description: "Send a message",
        condition: { type: "messages", threshold: 1 },
        rewardCoins: 50,
        rewardRoleId: ROLE,
      })
      .returning();
    const achievement = inserted[0];
    if (!achievement) throw new Error("achievement not inserted");

    expect(await engagement.grant(ALICE, achievement.id)).toBe(true);
    expect(await engagement.grant(ALICE, achievement.id)).toBe(false);
    expect((await economy.balance(ALICE)).balance).toBe(50);
    expect(discord.memberRoles.get(ALICE)?.has(ROLE)).toBe(true);
    expect((await engagement.memberAchievements(ALICE)).map((row) => row.key)).toEqual(["first_message"]);
    expect((await engagement.achievements()).map((row) => row.key)).toEqual(["first_message"]);
  });
});

describe("polls", () => {
  it("validates the question and options", async () => {
    const base = { channelId: GENERAL, multipleChoice: false, anonymous: false, createdBy: OWNER };
    await expect(
      engagement.createPoll({ ...base, question: "hi", options: ["a", "b"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.createPoll({ ...base, question: "Lunch?", options: ["a"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.createPoll({ ...base, question: "Lunch?", options: ["a", "A"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.createPoll({
        ...base,
        question: "Lunch?",
        options: ["a", "b"],
        endsAt: new Date("2020-01-01T00:00:00Z"),
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("replaces a member's vote and keeps a tally", async () => {
    const poll = await engagement.createPoll({
      channelId: GENERAL,
      question: "Best edition?",
      options: ["Java", "Bedrock"],
      multipleChoice: false,
      anonymous: false,
      createdBy: OWNER,
    });
    expect(poll.options).toEqual([
      { id: "opt1", label: "Java" },
      { id: "opt2", label: "Bedrock" },
    ]);

    expect(await engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt1"] })).toEqual({
      opt1: 1,
    });
    expect(await engagement.vote({ pollId: poll.id, discordId: BOB, optionIds: ["opt2"] })).toEqual({
      opt1: 1,
      opt2: 1,
    });
    // Alice changes her mind.
    expect(await engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt2"] })).toEqual({
      opt2: 2,
    });
    expect(await db.select().from(pollVotes)).toHaveLength(2);

    await expect(
      engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt1", "opt2"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt9"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: [] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      engagement.vote({
        pollId: "00000000-0000-4000-8000-000000000000",
        discordId: ALICE,
        optionIds: ["opt1"],
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("allows several options on a multiple-choice poll", async () => {
    const poll = await engagement.createPoll({
      channelId: GENERAL,
      question: "Which events?",
      options: ["PvP", "Build", "Race"],
      multipleChoice: true,
      anonymous: true,
      createdBy: OWNER,
    });
    expect(
      await engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt1", "opt3", "opt1"] }),
    ).toEqual({ opt1: 1, opt3: 1 });
  });

  it("rejects votes after the deadline or once closed", async () => {
    const endsAt = new Date(current.getTime() + 60_000);
    const poll = await engagement.createPoll({
      channelId: GENERAL,
      question: "Quick poll",
      options: ["Yes", "No"],
      multipleChoice: false,
      anonymous: false,
      createdBy: OWNER,
      endsAt,
    });
    current = new Date(endsAt.getTime() + 1);
    await expect(
      engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt1"] }),
    ).rejects.toBeInstanceOf(ValidationError);

    const closed = await engagement.closePoll(poll.id);
    expect(closed.poll.status).toBe("closed");
    await expect(
      engagement.vote({ pollId: poll.id, discordId: ALICE, optionIds: ["opt1"] }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(engagement.closePoll("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe("reaction roles", () => {
  it("finds enabled role options for a message", async () => {
    const messageId = "700000000000000001";
    await createRoleConfig(db, {
      guildId: GUILD,
      type: "reaction",
      roleId: ROLE,
      label: "Notify",
      emoji: "🔔",
      channelId: GENERAL,
      messageId,
    });
    await createRoleConfig(db, {
      guildId: GUILD,
      type: "reaction",
      roleId: "400000000000000005",
      label: "Other",
      messageId: "700000000000000002",
    });
    expect((await engagement.rolesForMessage(messageId)).map((row) => row.label)).toEqual(["Notify"]);
    expect(await engagement.rolesForMessage("700000000000000002")).toHaveLength(1);
  });
});

describe("reward wiring", () => {
  it("never calls the reward hook for ordinary messages", async () => {
    const onReward = vi.fn(async () => undefined);
    const service = new EngagementService({
      db,
      discord,
      settings,
      logger,
      guildId: GUILD,
      dispatcher: new NotificationRouter({
        db,
        notifications: new NotificationService(db, discord, logger),
        logger,
      }),
      now: () => current,
      onReward,
    });
    await service.handleMessage(ALICE, false);
    expect(onReward).not.toHaveBeenCalled();
  });
});
