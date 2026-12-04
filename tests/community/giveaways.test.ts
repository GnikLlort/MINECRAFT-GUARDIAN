import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SettingsRepository, giveawayEntries, type Database } from "@guardian/database";
import { GiveawayService, drawWinners } from "@guardian/community";
import { ConflictError, NotFoundError, ValidationError, createLogger } from "@guardian/shared";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ALICE = "500000000000000005";
const BOB = "500000000000000006";
const CAROL = "500000000000000007";
const GUILD = "900000000000000001";
const GENERAL = "910000000000000002";

const logger = createLogger({ service: "giveaways-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let service: GiveawayService;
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
  discord = new FakeDiscordGateway({ id: GUILD, name: "Test Guild", ownerId: OWNER, memberCount: 5, iconUrl: null });
  discord.addChannel({ id: GENERAL, name: "general", type: 0 });
  current = new Date("2026-03-01T10:00:00.000Z");
  service = new GiveawayService({
    db,
    discord,
    settings: new SettingsRepository(db, 0),
    logger,
    guildId: GUILD,
    dispatcher: new NotificationRouter({ db, notifications: new NotificationService(db, discord, logger), logger }),
    now: () => current,
  });
});

describe("drawWinners", () => {
  it("returns unique winners and never more than the entry count", () => {
    const entries = [{ discordId: ALICE, weight: 1 }, { discordId: BOB, weight: 1 }, { discordId: CAROL, weight: 1 }];
    expect(drawWinners([], 3)).toEqual([]);
    expect(drawWinners(entries, 0)).toEqual([]);
    const winners = drawWinners(entries, 10);
    expect(winners).toHaveLength(3);
    expect(new Set(winners).size).toBe(3);
    expect(drawWinners(entries, 2)).toHaveLength(2);
  });

  it("favours heavier entries", () => {
    const entries = [{ discordId: ALICE, weight: 1 }, { discordId: BOB, weight: 999 }];
    let bob = 0;
    for (let i = 0; i < 200; i += 1) {
      if (drawWinners(entries, 1)[0] === BOB) bob += 1;
    }
    expect(bob).toBeGreaterThan(180);
  });

  it("treats zero and fractional weights as one unit", () => {
    const entries = [{ discordId: ALICE, weight: 0 }, { discordId: BOB, weight: 0.5 }];
    for (let i = 0; i < 50; i += 1) {
      expect(drawWinners(entries, 2)).toHaveLength(2);
    }
  });
});

describe("GiveawayService", () => {
  const base = { channelId: GENERAL, winnerCount: 1, durationMinutes: 60, createdBy: OWNER };

  it("validates the input", async () => {
    await expect(service.create({ ...base, title: "hi", prize: "Rank" })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.create({ ...base, title: "Launch", prize: "  " })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.create({ ...base, title: "Launch", prize: "Rank", winnerCount: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.create({ ...base, title: "Launch", prize: "Rank", durationMinutes: 0 })).rejects.toBeInstanceOf(ValidationError);
    await expect(service.create({ ...base, title: "Launch", prize: "Rank", durationMinutes: 50_000 })).rejects.toBeInstanceOf(ValidationError);
  });

  it("creates, enters once and draws a winner", async () => {
    const now = new Date("2026-03-01T10:00:00.000Z");
    const giveaway = await service.create({ ...base, title: "  Launch   party ", prize: "VIP rank", description: "Celebrate", now });
    expect(giveaway.title).toBe("Launch party");
    expect(giveaway.status).toBe("active");
    expect(giveaway.endsAt.toISOString()).toBe("2026-03-01T11:00:00.000Z");
    expect(discord.messages.at(-1)?.payload.content).toContain("VIP rank");

    await service.enter(giveaway.id, ALICE);
    await expect(service.enter(giveaway.id, ALICE)).rejects.toBeInstanceOf(ConflictError);
    await service.enter(giveaway.id, BOB);
    expect(await db.select().from(giveawayEntries)).toHaveLength(2);

    const ended = await service.end(giveaway.id, OWNER);
    expect(ended.winners).toHaveLength(1);
    expect([ALICE, BOB]).toContain(ended.winners[0]);
    expect(ended.giveaway.status).toBe("ended");
    expect(ended.giveaway.winners).toEqual(ended.winners);
    expect(discord.messages.at(-1)?.payload.allowedMentions?.users).toEqual(ended.winners);

    await expect(service.end(giveaway.id, OWNER)).rejects.toBeInstanceOf(ConflictError);
    await expect(service.enter(giveaway.id, CAROL)).rejects.toBeInstanceOf(ConflictError);
  });

  it("ends with no entries", async () => {
    const giveaway = await service.create({ ...base, title: "Empty", prize: "Nothing" });
    const ended = await service.end(giveaway.id, OWNER);
    expect(ended.winners).toEqual([]);
    expect(discord.messages.at(-1)?.payload.content).toContain("no entries");
  });

  it("reports unknown giveaways and refuses to cancel an ended one", async () => {
    await expect(service.enter("00000000-0000-4000-8000-000000000000", ALICE)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.end("00000000-0000-4000-8000-000000000000", OWNER)).rejects.toBeInstanceOf(NotFoundError);
    const giveaway = await service.create({ ...base, title: "Cancel me", prize: "Rank" });
    const cancelled = await service.cancel(giveaway.id, OWNER);
    expect(cancelled.status).toBe("cancelled");
    await expect(service.enter(giveaway.id, ALICE)).rejects.toBeInstanceOf(ConflictError);

    const other = await service.create({ ...base, title: "Finished", prize: "Rank" });
    await service.end(other.id, OWNER);
    await expect(service.cancel(other.id, OWNER)).rejects.toBeInstanceOf(ConflictError);
  });

  it("ends only the giveaways whose deadline has passed", async () => {
    const start = new Date("2026-03-01T10:00:00.000Z");
    const due = await service.create({ ...base, title: "Due", prize: "Rank", durationMinutes: 30, now: start });
    const later = await service.create({ ...base, title: "Later", prize: "Rank", durationMinutes: 120, now: start });
    await service.enter(due.id, ALICE);

    expect(await service.endDue(new Date("2026-03-01T10:15:00.000Z"))).toBe(0);
    expect(await service.endDue(new Date("2026-03-01T11:00:00.000Z"))).toBe(1);
    expect((await service.list({ page: 1, pageSize: 10 })).items.find((row) => row.id === due.id)?.status).toBe("ended");
    expect((await service.list({ page: 1, pageSize: 10 })).items.find((row) => row.id === later.id)?.status).toBe("active");
  });
});
