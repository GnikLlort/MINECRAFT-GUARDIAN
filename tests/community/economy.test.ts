import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  ECONOMY_MAX_BALANCE,
  SettingsRepository,
  auditLogs,
  economyTransactions,
  shopItems,
  type Database,
} from "@guardian/database";
import { CommunityConfigSchema, EconomyService, feeFor } from "@guardian/community";
import {
  ConflictError,
  ExternalServiceError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  createLogger,
} from "@guardian/shared";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ALICE = "500000000000000005";
const BOB = "500000000000000006";
const GUILD = "900000000000000001";
const ROLE = "400000000000000004";

const logger = createLogger({ service: "economy-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let settings: SettingsRepository;
let economy: EconomyService;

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
  settings = new SettingsRepository(db, 0);
  economy = new EconomyService({ db, discord, settings, logger, guildId: GUILD });
});

describe("feeFor", () => {
  it("computes basis points without leaving the safe integer range", () => {
    expect(feeFor(0, 250)).toBe(0);
    expect(feeFor(100, 250)).toBe(2);
    expect(feeFor(1000, 250)).toBe(25);
    expect(feeFor(1, 5000)).toBe(0);
    expect(feeFor(9_999, 1)).toBe(0);
    expect(feeFor(1_000_000_000_000, 250)).toBe(25_000_000_000);
    expect(feeFor(1_000_000_000_001, 1)).toBe(100_000_000);
  });
});

describe("credits and debits", () => {
  it("records every balance change as a ledger row", async () => {
    const credited = await economy.credit({ discordId: ALICE, amount: 500, type: "reward", idempotencyKey: "k1", createdBy: OWNER });
    expect(credited.account.balance).toBe(500);
    expect(credited.duplicate).toBe(false);

    const debited = await economy.debit({ discordId: ALICE, amount: 200, type: "shop_purchase", idempotencyKey: "k2", createdBy: ALICE });
    expect(debited.account.balance).toBe(300);
    expect(debited.account.lifetimeEarned).toBe(500);
    expect(debited.account.lifetimeSpent).toBe(200);

    const ledger = await db.select().from(economyTransactions).where(eq(economyTransactions.discordId, ALICE));
    expect(ledger).toHaveLength(2);
    expect(ledger.map((row) => row.balanceAfter).sort()).toEqual([300, 500]);
  });

  it("rejects fractional, negative and oversized amounts", async () => {
    for (const amount of [1.5, -5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(
        economy.credit({ discordId: ALICE, amount, type: "reward", idempotencyKey: `bad-${String(amount)}`, createdBy: OWNER }),
      ).rejects.toBeInstanceOf(ValidationError);
    }
    expect((await economy.balance(ALICE)).balance).toBe(0);
  });

  it("applies an idempotency key once", async () => {
    await economy.credit({ discordId: ALICE, amount: 100, type: "reward", idempotencyKey: "same", createdBy: OWNER });
    const again = await economy.credit({ discordId: ALICE, amount: 100, type: "reward", idempotencyKey: "same", createdBy: OWNER });
    expect(again.duplicate).toBe(true);
    expect(again.account.balance).toBe(100);
    expect(await db.select().from(economyTransactions)).toHaveLength(1);
  });

  it("never lets a balance go below zero", async () => {
    await economy.credit({ discordId: ALICE, amount: 100, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
    await expect(economy.debit({ discordId: ALICE, amount: 101, type: "shop_purchase", idempotencyKey: "d1", createdBy: ALICE })).rejects.toBeInstanceOf(
      ConflictError,
    );
    expect((await economy.balance(ALICE)).balance).toBe(100);
    expect(await db.select().from(economyTransactions)).toHaveLength(1);
  });

  it("never lets a balance exceed the schema maximum", async () => {
    await economy.credit({ discordId: ALICE, amount: ECONOMY_MAX_BALANCE, type: "reward", idempotencyKey: "max", createdBy: OWNER });
    expect((await economy.balance(ALICE)).balance).toBe(ECONOMY_MAX_BALANCE);
    await expect(economy.credit({ discordId: ALICE, amount: 1, type: "reward", idempotencyKey: "over", createdBy: OWNER })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await economy.balance(ALICE)).balance).toBe(ECONOMY_MAX_BALANCE);
  });

  it("serialises concurrent debits so an account cannot be overdrawn", async () => {
    await economy.credit({ discordId: ALICE, amount: 100, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
    const results = await Promise.allSettled([
      economy.debit({ discordId: ALICE, amount: 80, type: "shop_purchase", idempotencyKey: "a", createdBy: ALICE }),
      economy.debit({ discordId: ALICE, amount: 80, type: "shop_purchase", idempotencyKey: "b", createdBy: ALICE }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect((await economy.balance(ALICE)).balance).toBe(20);
  });

  it("applies a repeated idempotency key once under concurrency", async () => {
    await Promise.all([
      economy.credit({ discordId: ALICE, amount: 50, type: "reward", idempotencyKey: "race", createdBy: OWNER }),
      economy.credit({ discordId: ALICE, amount: 50, type: "reward", idempotencyKey: "race", createdBy: OWNER }),
    ]);
    expect((await economy.balance(ALICE)).balance).toBe(50);
    expect(await db.select().from(economyTransactions)).toHaveLength(1);
  });
});

describe("transfers", () => {
  beforeEach(async () => {
    await economy.credit({ discordId: ALICE, amount: 1000, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
  });

  it("moves the amount and charges the fee to the sender", async () => {
    await settings.set("community.config", { economy: { transferFeeBps: 250 } }, CommunityConfigSchema, OWNER);
    const result = await economy.transfer({ fromId: ALICE, toId: BOB, amount: 400, idempotencyKey: "t1" });
    expect(result.fee).toBe(10);
    expect(result.from.balance).toBe(590);
    expect(result.to.balance).toBe(400);
    expect(result.duplicate).toBe(false);

    const ledger = await db.select().from(economyTransactions);
    expect(ledger).toHaveLength(3);
    expect(ledger.filter((row) => row.type === "transfer_out").map((row) => row.amount)).toEqual([-410]);
    expect(ledger.filter((row) => row.type === "transfer_in").map((row) => row.amount)).toEqual([400]);
  });

  it("rejects self transfers, zero amounts and overdrafts", async () => {
    await expect(economy.transfer({ fromId: ALICE, toId: ALICE, amount: 10, idempotencyKey: "s" })).rejects.toBeInstanceOf(ValidationError);
    await expect(economy.transfer({ fromId: ALICE, toId: BOB, amount: 0, idempotencyKey: "z" })).rejects.toBeInstanceOf(ValidationError);
    await expect(economy.transfer({ fromId: ALICE, toId: BOB, amount: 1001, idempotencyKey: "o" })).rejects.toBeInstanceOf(ConflictError);
    expect((await economy.balance(ALICE)).balance).toBe(1000);
    expect((await economy.balance(BOB)).balance).toBe(0);
  });

  it("does not move money twice for the same key", async () => {
    await economy.transfer({ fromId: ALICE, toId: BOB, amount: 100, idempotencyKey: "dup" });
    const again = await economy.transfer({ fromId: ALICE, toId: BOB, amount: 100, idempotencyKey: "dup" });
    expect(again.duplicate).toBe(true);
    expect((await economy.balance(ALICE)).balance).toBe(900);
    expect((await economy.balance(BOB)).balance).toBe(100);
  });

  it("handles transfers in both directions at the same time", async () => {
    await economy.credit({ discordId: BOB, amount: 1000, type: "reward", idempotencyKey: "seed-bob", createdBy: OWNER });
    const results = await Promise.allSettled([
      economy.transfer({ fromId: ALICE, toId: BOB, amount: 300, idempotencyKey: "ab" }),
      economy.transfer({ fromId: BOB, toId: ALICE, amount: 700, idempotencyKey: "ba" }),
    ]);
    expect(results.every((result) => result.status === "fulfilled")).toBe(true);
    expect((await economy.balance(ALICE)).balance).toBe(1400);
    expect((await economy.balance(BOB)).balance).toBe(600);
  });
});

describe("claims", () => {
  it("pays the daily reward once per cooldown", async () => {
    const day1 = new Date("2026-01-01T10:00:00.000Z");
    const first = await economy.claim({ discordId: ALICE, kind: "daily", now: day1 });
    expect(first.amount).toBe(250);
    expect(first.account.balance).toBe(250);

    await expect(economy.claim({ discordId: ALICE, kind: "daily", now: new Date("2026-01-01T18:00:00.000Z") })).rejects.toBeInstanceOf(RateLimitError);
    const next = await economy.claim({ discordId: ALICE, kind: "daily", now: new Date("2026-01-02T10:00:00.000Z") });
    expect(next.account.balance).toBe(500);
  });

  it("keeps daily and weekly cooldowns separate", async () => {
    const now = new Date("2026-01-01T10:00:00.000Z");
    await economy.claim({ discordId: ALICE, kind: "daily", now });
    const weekly = await economy.claim({ discordId: ALICE, kind: "weekly", now });
    expect(weekly.account.balance).toBe(1750);
    await expect(economy.claim({ discordId: ALICE, kind: "weekly", now: new Date("2026-01-05T10:00:00.000Z") })).rejects.toBeInstanceOf(RateLimitError);
    await expect(economy.claim({ discordId: ALICE, kind: "weekly", now: new Date("2026-01-08T10:00:00.000Z") })).resolves.toMatchObject({ amount: 1500 });
  });
});

describe("shop", () => {
  it("sells an item, decrements stock and adds it to the inventory", async () => {
    const item = await economy.createShopItem({ name: "VIP", price: 300, type: "role", roleId: ROLE, stock: 2 }, OWNER);
    await economy.credit({ discordId: ALICE, amount: 1000, type: "reward", idempotencyKey: "seed", createdBy: OWNER });

    const purchase = await economy.purchase({ discordId: ALICE, itemId: item.id, idempotencyKey: "p1" });
    expect(purchase.account.balance).toBe(700);
    expect(discord.memberRoles.get(ALICE)?.has(ROLE)).toBe(true);
    expect((await db.select().from(shopItems).where(eq(shopItems.id, item.id)))[0]?.stock).toBe(1);
    expect((await economy.inventory(ALICE)).map((entry) => entry.item.name)).toEqual(["VIP"]);

    // A repeated key is a no-op.
    const repeat = await economy.purchase({ discordId: ALICE, itemId: item.id, idempotencyKey: "p1" });
    expect(repeat.account.balance).toBe(700);
    expect((await economy.inventory(ALICE))[0]?.quantity).toBe(1);
  });

  it("refunds the sale completely when the role cannot be granted", async () => {
    const item = await economy.createShopItem({ name: "VIP", price: 300, type: "role", roleId: ROLE, stock: 1 }, OWNER);
    await economy.credit({ discordId: ALICE, amount: 1000, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
    discord.failures.set("addMemberRole", new ExternalServiceError("Missing permissions"));

    await expect(economy.purchase({ discordId: ALICE, itemId: item.id, idempotencyKey: "p1" })).rejects.toBeInstanceOf(ExternalServiceError);
    expect((await economy.balance(ALICE)).balance).toBe(1000);
    expect(await economy.inventory(ALICE)).toHaveLength(0);
    expect((await db.select().from(shopItems).where(eq(shopItems.id, item.id)))[0]?.stock).toBe(1);
    const refund = await db.select().from(economyTransactions).where(eq(economyTransactions.type, "refund"));
    expect(refund.map((row) => row.amount)).toEqual([300]);
  });

  it("refuses to sell out-of-stock items or to unaffordable ones", async () => {
    const item = await economy.createShopItem({ name: "Perk", price: 300, type: "perk", stock: 0 }, OWNER);
    await economy.credit({ discordId: ALICE, amount: 200, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
    await expect(economy.purchase({ discordId: ALICE, itemId: item.id, idempotencyKey: "p1" })).rejects.toBeInstanceOf(ConflictError);
    expect((await economy.balance(ALICE)).balance).toBe(200);

    const unlimited = await economy.createShopItem({ name: "Cosmetic", price: 100, type: "cosmetic" }, OWNER);
    await economy.purchase({ discordId: ALICE, itemId: unlimited.id, idempotencyKey: "p2" });
    await economy.purchase({ discordId: ALICE, itemId: unlimited.id, idempotencyKey: "p3" });
    expect((await economy.inventory(ALICE))[0]?.quantity).toBe(2);
    await expect(economy.purchase({ discordId: ALICE, itemId: "00000000-0000-4000-8000-000000000000", idempotencyKey: "p4" })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("validates shop items", async () => {
    await expect(economy.createShopItem({ name: "Bad", price: 1.5, type: "perk" }, OWNER)).rejects.toBeInstanceOf(ValidationError);
    await expect(economy.createShopItem({ name: "Bad", price: 10, type: "role" }, OWNER)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("staff adjustments and reporting", () => {
  it("audits admin adjustments and requires a reason", async () => {
    await economy.credit({ discordId: ALICE, amount: 500, type: "reward", idempotencyKey: "seed", createdBy: OWNER });
    const account = await economy.adminAdjust({ discordId: ALICE, amount: -250, reason: "Chargeback", actorId: OWNER, idempotencyKey: "adj1" });
    expect(account.balance).toBe(250);
    await expect(
      economy.adminAdjust({ discordId: ALICE, amount: 100, reason: "  ", actorId: OWNER, idempotencyKey: "adj2" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      economy.adminAdjust({ discordId: ALICE, amount: 0, reason: "Nothing", actorId: OWNER, idempotencyKey: "adj3" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      economy.adminAdjust({ discordId: ALICE, amount: -1000, reason: "Overdraw", actorId: OWNER, idempotencyKey: "adj4" }),
    ).rejects.toBeInstanceOf(ConflictError);

    const after = await economy.adminAdjust({ discordId: ALICE, amount: 100, reason: "Event prize", actorId: OWNER, idempotencyKey: "adj5" });
    expect(after.balance).toBe(350);
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, "economy.admin_adjust"));
    expect(audits).toHaveLength(2);
    expect(audits.at(-1)?.metadata).toMatchObject({ amount: 100, reason: "Event prize", balanceAfter: 350 });
  });

  it("lists the leaderboard, totals and transactions", async () => {
    await economy.credit({ discordId: ALICE, amount: 300, type: "reward", idempotencyKey: "a", createdBy: OWNER });
    await economy.credit({ discordId: BOB, amount: 900, type: "reward", idempotencyKey: "b", createdBy: OWNER });
    expect((await economy.leaderboard()).map((row) => row.discordId)).toEqual([BOB, ALICE]);
    expect(await economy.totals()).toEqual({ accounts: 2, totalBalance: 1200 });
    expect(await economy.transactions(ALICE)).toMatchObject({ total: 1 });
  });

  it("can be disabled", async () => {
    await settings.set("community.config", { economy: { enabled: false } }, CommunityConfigSchema, OWNER);
    await expect(economy.transfer({ fromId: ALICE, toId: BOB, amount: 1, idempotencyKey: "x" })).rejects.toBeInstanceOf(ValidationError);
    await expect(economy.claim({ discordId: ALICE, kind: "daily" })).rejects.toBeInstanceOf(ValidationError);
  });
});
