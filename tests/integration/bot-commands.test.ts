import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  appeals,
  lockdownSnapshots,
  moderationCases,
  punishments,
  quarantineRecords,
  systemHealth,
  setTenantEntitlementOverride,
  requireTenantId,
  tickets,
  warnings,
  type Database,
} from "@guardian/database";
import { bootstrapOwner } from "@guardian/permissions";
import { createLogger } from "@guardian/shared";
import type { ReplyPayload } from "../../apps/bot/src/commands/index.js";
import { createBotContext, type BotContext } from "../../apps/bot/src/context.js";
import { CommandRouter, type CommandInvocation } from "../../apps/bot/src/router.js";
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
const GENERAL = "920000000000000002";
const BOT = "999999999999999999";

const logger = createLogger({ service: "bot-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let ctx: BotContext;
let router: CommandRouter;

interface Replies {
  result: string;
  payloads: ReplyPayload[];
  text: string;
  embeds: NonNullable<ReplyPayload["embeds"]>;
  last: ReplyPayload | undefined;
}

async function invoke(
  commandName: string,
  subcommand: string | null,
  userId: string,
  values: CommandInvocation["values"] = {},
  channelId = GENERAL,
): Promise<Replies> {
  const payloads: ReplyPayload[] = [];
  const result = await router.handle({
    commandName,
    subcommand,
    userId,
    channelId,
    guildId: GUILD,
    values,
    reply: async (payload) => {
      payloads.push(payload);
    },
  });
  return {
    result,
    payloads,
    text: payloads.map((payload) => payload.content ?? "").join("\n"),
    embeds: payloads.flatMap((payload) => payload.embeds ?? []),
    last: payloads.at(-1),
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
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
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
    ping: async () => ({
      online: true,
      latencyMs: 12,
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
    }),
  });
  await ctx.authz.assignRole({ discordId: ADMIN, role: "ADMINISTRATOR", assignedBy: OWNER });
  await ctx.authz.assignRole({ discordId: HEAD_MOD, role: "HEAD_MODERATOR", assignedBy: OWNER });
  await ctx.authz.assignRole({ discordId: MOD, role: "MODERATOR", assignedBy: OWNER });
  await ctx.moderation.updateConfig({ modLogChannelId: MOD_LOG }, OWNER);
  router = new CommandRouter(ctx);
});

describe("routing and authorization", () => {
  it("reports unknown commands and other guilds without running anything", async () => {
    const unknown = await invoke("nope", null, MEMBER);
    expect(unknown.result).toBe("unknown");
    expect(unknown.text).toBe("Unknown command.");
    expect(unknown.last?.ephemeral).toBe(true);

    const subcommand = await invoke("mod", "nope", OWNER);
    expect(subcommand.result).toBe("unknown");

    const payloads: ReplyPayload[] = [];
    const otherGuild = await router.handle({
      commandName: "help",
      subcommand: null,
      userId: MEMBER,
      channelId: GENERAL,
      guildId: "900000000000000099",
      values: {},
      reply: async (payload) => {
        payloads.push(payload);
      },
    });
    expect(otherGuild).toBe("handled");
    expect(payloads[0]?.content).toBe("This bot is not configured for this server.");
  });

  it("refuses a command the member lacks the permission for", async () => {
    const result = await invoke("mod", "ban", MEMBER, { user: OTHER, reason: "Raiding" });
    expect(result.text).toContain("**Ban and unban members**");
    expect(result.last?.ephemeral).toBe(true);
    expect(discord.bans.size).toBe(0);
    expect(await db.select().from(moderationCases)).toHaveLength(0);

    // A moderator can warn but cannot ban.
    const mod = await invoke("mod", "ban", MOD, { user: OTHER, reason: "Raiding" });
    expect(mod.text).toContain("**Ban and unban members**");
    expect(discord.bans.size).toBe(0);
  });

  it("answers ephemeral by default and only goes public when a command opts in", async () => {
    const warn = await invoke("mod", "warn", MOD, { user: MEMBER, reason: "Spamming" });
    expect(warn.last?.ephemeral).toBe(true);
    const daily = await invoke("economy", "daily", MEMBER);
    expect(daily.last?.ephemeral).toBe(false);
  });

  it("reports invalid options and bad input without calling a service", async () => {
    const missing = await invoke("mod", "kick", MOD, { user: MEMBER });
    expect(missing.text).toContain("Invalid options: reason:");
    expect(discord.callsTo("kickMember")).toHaveLength(0);

    const notAnId = await invoke("mod", "kick", MOD, { user: "steve", reason: "Spamming" });
    expect(notAnId.text).toContain("Invalid options: user:");

    const duration = await invoke("mod", "timeout", MOD, {
      user: MEMBER,
      reason: "Cooling off",
      duration: "soon",
    });
    expect(duration.text).toBe("Duration must look like 30s, 10m, 2h or 1d12h");
    expect(discord.timeouts.size).toBe(0);

    const tooLong = await invoke("mod", "timeout", MOD, {
      user: MEMBER,
      reason: "Cooling off",
      duration: "29d",
    });
    expect(tooLong.text).toContain("must not exceed 28d");
  });

  it("survives a reply that Discord rejects", async () => {
    const result = await router.handle({
      commandName: "help",
      subcommand: null,
      userId: MEMBER,
      channelId: GENERAL,
      guildId: GUILD,
      values: {},
      reply: async () => {
        throw new Error("Unknown interaction");
      },
    });
    expect(result).toBe("handled");
  });

  it("hides internal errors from the member", async () => {
    discord.failures.set("getChannels", new Error("token leaked in message"));
    const result = await invoke("security", "lockdown", OWNER, { action: "on", reason: "Raid in progress" });
    expect(result.text).toBe("Something went wrong. The error has been logged.");
  });
});

describe("/mod", () => {
  it("warns a member and records the case, the warning and the audit entry", async () => {
    const result = await invoke("mod", "warn", MOD, {
      user: MEMBER,
      reason: "Spamming invites",
      severity: "severe",
    });
    expect(result.embeds[0]?.title).toBe("Warning #1");
    const [warning] = await db.select().from(warnings);
    expect(warning).toMatchObject({
      targetDiscordId: MEMBER,
      moderatorDiscordId: MOD,
      severity: "severe",
      points: 3,
    });
    const [moderationCase] = await db.select().from(moderationCases);
    expect(moderationCase).toMatchObject({ action: "warn", source: "manual" });
    const audit = await db.query.auditLogs.findFirst({
      where: (table, { eq: equals }) => equals(table.action, "moderation.warn"),
    });
    expect(audit?.actorId).toBe(MOD);
  });

  it("times a member out and lifts the timeout again", async () => {
    const before = Date.now();
    const result = await invoke("mod", "timeout", MOD, {
      user: MEMBER,
      reason: "Cooling off",
      duration: "10m",
    });
    expect(result.embeds[0]?.title).toBe("Timeout #1");
    const until = discord.timeouts.get(MEMBER);
    expect(until?.getTime()).toBeGreaterThanOrEqual(before + 600_000);
    expect(until?.getTime()).toBeLessThanOrEqual(Date.now() + 600_000);

    const lifted = await invoke("mod", "untimeout", MOD, { user: MEMBER, reason: "Appeal accepted" });
    expect(lifted.embeds[0]?.title).toBe("Timeout lifted #2");
    expect(discord.timeouts.has(MEMBER)).toBe(false);
  });

  it("bans and unbans with the ban permission only", async () => {
    const banned = await invoke("mod", "ban", HEAD_MOD, {
      user: MEMBER,
      reason: "Raiding the server",
      "delete-messages": 3_600,
    });
    expect(banned.embeds[0]?.title).toBe("Ban #1");
    expect(discord.bans.has(MEMBER)).toBe(true);
    expect(discord.callsTo("banMember")[0]?.args[2]).toBe(3_600);
    const [punishment] = await db.select().from(punishments);
    expect(punishment).toMatchObject({ type: "ban", status: "active" });

    const unbanned = await invoke("mod", "unban", HEAD_MOD, { user: MEMBER, reason: "Appeal accepted" });
    expect(unbanned.embeds[0]?.title).toBe("Unban #2");
    expect(discord.bans.has(MEMBER)).toBe(false);
  });

  it("never moderates the owner", async () => {
    for (const subcommand of ["warn", "kick", "ban"]) {
      const result = await invoke("mod", subcommand, HEAD_MOD, { user: OWNER, reason: "Trying it on" });
      expect(result.text, subcommand).toMatch(/owner/i);
    }
    expect(discord.bans.size).toBe(0);
    expect(await db.select().from(moderationCases)).toHaveLength(0);
  });

  it("lists, shows, edits and deletes cases", async () => {
    await invoke("mod", "warn", MOD, { user: MEMBER, reason: "First warning" });
    await invoke("mod", "warn", MOD, { user: MEMBER, reason: "Second warning" });

    const list = await invoke("mod", "cases", MOD, { user: MEMBER });
    expect(list.embeds[0]?.description).toContain("**#2** warn - Second warning");
    expect(list.embeds[0]?.footer?.text).toContain("2 total");

    const view = await invoke("mod", "case", MOD, { number: 1 });
    expect(view.embeds[0]?.title).toBe("Moderation case #1");
    expect(view.embeds[0]?.fields).toContainEqual({ name: "Reason", value: "First warning" });

    const missing = await invoke("mod", "case", MOD, { number: 99 });
    expect(missing.text).toBe("Case not found");

    expect((await invoke("mod", "case-reason", MEMBER, { number: 1, reason: "Typo" })).text).toContain(
      "**Manage moderation cases**",
    );
    const edited = await invoke("mod", "case-reason", HEAD_MOD, { number: 1, reason: "Typo in the reason" });
    expect(edited.embeds[0]?.fields).toContainEqual({ name: "Reason", value: "Typo in the reason" });

    const deleted = await invoke("mod", "case-delete", HEAD_MOD, { number: 1, reason: "Duplicate" });
    expect(deleted.embeds[0]?.title).toBe("Case #1 deleted");
    expect((await invoke("mod", "case", MOD, { number: 1 })).text).toBe("Case not found");
    expect((await invoke("mod", "cases", MOD, { user: MEMBER })).embeds[0]?.footer?.text).toContain(
      "1 total",
    );
  });

  it("lists warnings and removes one by ID", async () => {
    await invoke("mod", "warn", MOD, { user: MEMBER, reason: "First warning" });
    await invoke("mod", "warn", MOD, { user: MEMBER, reason: "Second warning", points: 2 });
    const list = await invoke("mod", "warnings", MOD, { user: MEMBER });
    expect(list.embeds[0]?.footer?.text).toBe("3 active point(s)");
    expect(list.embeds[0]?.description).toContain("minor (1 pt) - First warning");
    expect(list.embeds[0]?.description).toContain("minor (2 pt) - Second warning");

    const [first] = await db.select().from(warnings).where(eq(warnings.reason, "First warning"));
    const removed = await invoke("mod", "warning-remove", HEAD_MOD, {
      id: first?.id ?? "",
      reason: "Issued by mistake",
    });
    expect(removed.embeds[0]?.title).toBe("Warning removed");
    const after = await invoke("mod", "warnings", MOD, { user: MEMBER });
    expect(after.embeds[0]?.footer?.text).toBe("2 active point(s)");
    expect(after.embeds[0]?.description).not.toContain("First warning");
  });

  it("reviews an appeal and lifts the punishment when it is approved", async () => {
    await invoke("mod", "ban", HEAD_MOD, { user: MEMBER, reason: "Raiding the server" });
    const [moderationCase] = await db.select().from(moderationCases);
    const { appealId } = await ctx.moderation.submitAppeal({
      caseId: moderationCase?.id ?? "",
      submittedBy: MEMBER,
      reason: "I was hacked and it will not happen again",
    });

    const pending = await invoke("mod", "appeals", HEAD_MOD);
    expect(pending.embeds[0]?.description).toContain(appealId);

    const deniedForMember = await invoke("mod", "appeal-review", MEMBER, {
      id: appealId,
      decision: "approved",
      notes: "Looks fine",
    });
    expect(deniedForMember.text).toContain("**Review appeals**");

    const approved = await invoke("mod", "appeal-review", HEAD_MOD, {
      id: appealId,
      decision: "approved",
      notes: "Account recovered, accepted",
    });
    expect(approved.embeds[0]?.title).toBe("Appeal approved #1");
    expect(discord.bans.has(MEMBER)).toBe(false);
    const [appeal] = await db.select().from(appeals);
    expect(appeal).toMatchObject({ status: "approved", reviewedBy: HEAD_MOD });
  });

  it("purges messages and sets slowmode in the current channel", async () => {
    const purge = await invoke("mod", "purge", HEAD_MOD, { count: 5 });
    expect(purge.embeds[0]?.fields).toContainEqual({ name: "Deleted", value: "0 message(s)", inline: true });
    expect(discord.callsTo("bulkDeleteMessages")[0]?.args[0]).toBe(GENERAL);

    const slowmode = await invoke("mod", "slowmode", ADMIN, { seconds: 30, reason: "Heated discussion" });
    expect(slowmode.embeds[0]?.title).toBe("Slowmode #2");
    expect(discord.callsTo("setChannelSlowmode")[0]?.args).toEqual([GENERAL, 30, expect.any(String)]);
  });
});

describe("/security", () => {
  it("reserves lockdown for the owner even when a staff role holds the permission", async () => {
    const refused = await invoke("security", "lockdown", ADMIN, { action: "on", reason: "Raid in progress" });
    expect(refused.text).toBe("Only the owner of this server can change the lockdown");
    expect(await db.select().from(lockdownSnapshots)).toHaveLength(0);

    const activated = await invoke("security", "lockdown", OWNER, {
      action: "on",
      reason: "Raid in progress",
    });
    expect(activated.embeds[0]?.title).toBe("Lockdown activated");
    const [snapshot] = await db.select().from(lockdownSnapshots);
    expect(snapshot?.status).toBe("active");
    expect(discord.callsTo("setChannelOverwrite").length).toBeGreaterThan(0);

    const again = await invoke("security", "lockdown", OWNER, { action: "on", reason: "Still under attack" });
    expect(again.embeds[0]?.title).toBe("Lockdown is already active");

    const released = await invoke("security", "lockdown", OWNER, { action: "off", reason: "Raid is over" });
    expect(released.embeds[0]?.title).toBe("Lockdown released");
    const [after] = await db.select().from(lockdownSnapshots);
    expect(after?.status).toBe("released");
  });

  it("shows anti-raid thresholds and incidents", async () => {
    const result = await invoke("security", "raid", MOD);
    expect(result.embeds[0]?.title).toBe("Anti-raid is enabled");
    expect(result.embeds[0]?.description).toContain("Joins: warning at 5/10s");
    expect(result.embeds[0]?.fields?.[0]?.value).toBe("No incidents recorded.");
  });

  it("quarantines, lists and releases a member", async () => {
    await ctx.verification.handleMemberJoin({
      discordId: MEMBER,
      username: "steve",
      globalName: "Steve",
      avatarUrl: null,
      hasCustomAvatar: false,
      accountCreatedAt: new Date(Date.now() - 3_600_000),
      joinedAt: new Date(),
    });
    const reviewed = await invoke("security", "review", ADMIN, {
      user: MEMBER,
      decision: "quarantine",
      reason: "Suspicious account",
    });
    expect(reviewed.embeds[0]?.title).toBe("Verification quarantine");
    expect(await db.select().from(quarantineRecords)).toHaveLength(1);

    expect((await invoke("security", "quarantine", MOD)).text).toContain("**Manage quarantined members**");
    const list = await invoke("security", "quarantine", HEAD_MOD);
    expect(list.embeds[0]?.description).toContain(`<@${MEMBER}>`);

    const released = await invoke("security", "release", HEAD_MOD, {
      user: MEMBER,
      reason: "Account verified manually",
    });
    expect(released.embeds[0]?.title).toBe("Quarantine released");
    const [record] = await db.select().from(quarantineRecords);
    expect(record).toMatchObject({ status: "released", releasedBy: HEAD_MOD });

    const again = await invoke("security", "release", HEAD_MOD, { user: MEMBER, reason: "Again" });
    expect(again.text).toBe("That member is not in quarantine");
  });
});

describe("/mc", () => {
  it("adds, lists, checks and removes a server", async () => {
    expect(
      (await invoke("mc", "add", MEMBER, { name: "SMP", address: "smp.example.com", edition: "java" })).text,
    ).toContain("**Manage Minecraft servers**");

    const added = await invoke("mc", "add", ADMIN, {
      name: "SMP",
      address: "smp.example.com",
      edition: "java",
    });
    expect(added.embeds[0]?.title).toBe("Server added");
    expect(added.embeds[0]?.fields).toContainEqual({
      name: "Address",
      value: "`smp.example.com:25565`",
      inline: true,
    });

    const list = await invoke("mc", "list", MOD);
    expect(list.embeds[0]?.description).toBe("**SMP** - unknown");

    const checked = await invoke("mc", "check", MOD, { name: "smp" });
    expect(checked.embeds[0]?.title).toBe("Check complete");
    expect(checked.embeds[0]?.fields).toContainEqual({ name: "Status", value: "online", inline: true });
    expect(checked.embeds[0]?.fields).toContainEqual({
      name: "Transition",
      value: "went_online",
      inline: true,
    });

    const history = await invoke("mc", "history", MOD, { name: "SMP", days: 7 });
    expect(history.embeds[0]?.title).toBe("SMP check history");
    expect(history.embeds[0]?.description).toContain("online");
    const incidents = await invoke("mc", "incidents", MOD, { name: "SMP" });
    expect(incidents.embeds[0]?.title).toBe("SMP incidents");
    expect(incidents.embeds[0]?.description).toContain("No incidents");

    const removed = await invoke("mc", "remove", ADMIN, { name: "SMP" });
    expect(removed.embeds[0]?.title).toBe("Server removed");
    expect((await invoke("mc", "list", MOD)).embeds[0]?.description).toBe("No servers are configured.");
  });

  it("reports unknown servers and invalid addresses", async () => {
    expect((await invoke("mc", "status", MOD, { name: "Nope" })).text).toBe('No server named "Nope"');
    const invalid = await invoke("mc", "add", ADMIN, {
      name: "Bad",
      address: "https://example.com/path",
      edition: "java",
    });
    expect(invalid.text).toContain("Address must be a hostname or IP address");
  });
});

describe("/ticket", () => {
  it("opens, claims and closes a ticket in its channel", async () => {
    const opened = await invoke("ticket", "open", MEMBER, {
      type: "general",
      subject: "Cannot connect to the server",
    });
    expect(opened.embeds[0]?.title).toBe("Ticket #1 opened");
    expect(opened.last?.ephemeral).toBe(false);
    const [ticket] = await db.select().from(tickets);
    const channelId = ticket?.channelId ?? "";
    expect(channelId).not.toBe("");

    const wrongChannel = await invoke("ticket", "claim", MOD, {}, GENERAL);
    expect(wrongChannel.text).toBe("Run this command inside a ticket channel");

    const claimed = await invoke("ticket", "claim", MOD, {}, channelId);
    expect(claimed.embeds[0]?.title).toBe("Ticket #1 claimed");

    const listed = await invoke("ticket", "list", MEMBER);
    expect(listed.embeds[0]?.description).toContain("**#1** Cannot connect to the server - claimed");

    const closed = await invoke("ticket", "close", MEMBER, { reason: "Solved" }, channelId);
    expect(closed.embeds[0]?.title).toBe("Ticket #1 closed");
    const [after] = await db.select().from(tickets);
    expect(after).toMatchObject({ status: "closed", closeReason: "Solved" });
  });

  it("limits how many tickets a member may have open", async () => {
    await invoke("ticket", "open", MEMBER, { type: "general", subject: "First question" });
    await invoke("ticket", "open", MEMBER, { type: "technical", subject: "Second question" });
    await invoke("ticket", "open", MEMBER, { type: "general", subject: "Third question" });
    const fourth = await invoke("ticket", "open", MEMBER, { type: "general", subject: "Fourth question" });
    expect(fourth.text).toBe("You already have 3 open ticket(s)");
  });
});

describe("/economy", () => {
  it("claims the daily reward once and shows the balance", async () => {
    const daily = await invoke("economy", "daily", MEMBER);
    expect(daily.embeds[0]?.description).toBe("You received **250** coins. Balance: **250**.");
    const again = await invoke("economy", "daily", MEMBER);
    expect(again.text).toMatch(/^Your daily reward is not ready yet\. Try again in \d+ second\(s\)\.$/);

    const balance = await invoke("economy", "balance", MEMBER);
    expect(balance.embeds[0]?.description).toBe("**250** coins");
    const other = await invoke("economy", "balance", MEMBER, { user: OTHER });
    expect(other.embeds[0]?.description).toBe("**0** coins");
  });

  it("transfers currency and refuses self-transfers", async () => {
    await ctx.economy.credit({
      discordId: MEMBER,
      amount: 500,
      type: "admin_adjust",
      idempotencyKey: "seed",
      createdBy: OWNER,
    });
    const sent = await invoke("economy", "transfer", MEMBER, { user: OTHER, amount: 120 });
    expect(sent.embeds[0]?.description).toContain("sent **120** coins");
    expect((await ctx.economy.balance(OTHER)).balance).toBe(120);
    expect((await ctx.economy.balance(MEMBER)).balance).toBe(380);

    const self = await invoke("economy", "transfer", MEMBER, { user: MEMBER, amount: 1 });
    expect(self.text).toBe("You cannot transfer to yourself");
    const broke = await invoke("economy", "transfer", MEMBER, { user: OTHER, amount: 10_000 });
    expect(broke.text).toBe("Insufficient balance");
  });

  it("adjusts a balance only with the community permission", async () => {
    const denied = await invoke("economy", "adjust", MEMBER, {
      user: OTHER,
      amount: 100,
      reason: "Event prize",
    });
    expect(denied.text).toContain("**Manage community modules**");

    const adjusted = await invoke("economy", "adjust", ADMIN, {
      user: OTHER,
      amount: 100,
      reason: "Event prize",
    });
    expect(adjusted.embeds[0]?.description).toBe(`<@${OTHER}>: +100 coins`);
    expect(adjusted.embeds[0]?.fields).toContainEqual({ name: "New balance", value: "100", inline: true });
  });

  it("lists the shop and buys an item", async () => {
    const item = await ctx.economy.createShopItem(
      { name: "Golden name", description: "A shiny name", price: 100, type: "cosmetic" },
      ADMIN,
    );
    await ctx.economy.credit({
      discordId: MEMBER,
      amount: 150,
      type: "admin_adjust",
      idempotencyKey: "seed",
      createdBy: OWNER,
    });

    const shop = await invoke("economy", "shop", MEMBER);
    expect(shop.embeds[0]?.description).toContain("**Golden name** - 100 coins");

    const bought = await invoke("economy", "buy", MEMBER, { id: item.id });
    expect(bought.embeds[0]?.title).toBe("Purchase complete");
    expect(bought.embeds[0]?.fields).toContainEqual({ name: "Balance", value: "50", inline: true });

    const tooExpensive = await invoke("economy", "buy", MEMBER, { id: item.id });
    expect(tooExpensive.text).toBe("Insufficient balance");
  });
});

describe("/giveaway", () => {
  it("starts, enters and ends a giveaway", async () => {
    const started = await invoke("giveaway", "start", ADMIN, {
      channel: GENERAL,
      title: "Diamonds",
      prize: "64 diamonds",
      winners: 1,
      duration: "2h",
    });
    expect(started.embeds[0]?.title).toBe("Giveaway started");
    const id =
      String(started.embeds[0]?.fields?.find((field) => field.name === "Enter with")?.value).match(
        /id:([0-9a-f-]{36})/,
      )?.[1] ?? "";
    expect(discord.messages.at(-1)?.payload.content).toContain("**Diamonds**");

    const entered = await invoke("giveaway", "enter", MEMBER, { id });
    expect(entered.embeds[0]?.title).toBe("You are entered");
    expect(entered.last?.ephemeral).toBe(false);
    const twice = await invoke("giveaway", "enter", MEMBER, { id });
    expect(twice.text).toBe("You have already entered");

    const listed = await invoke("giveaway", "list", MEMBER);
    expect(listed.embeds[0]?.description).toContain("**Diamonds**");

    expect((await invoke("giveaway", "end", MEMBER, { id })).text).toContain("**Manage community modules**");
    const ended = await invoke("giveaway", "end", ADMIN, { id });
    expect(ended.embeds[0]?.fields).toContainEqual({ name: "Winners", value: `<@${MEMBER}>` });
    expect((await invoke("giveaway", "end", ADMIN, { id })).text).toBe("This giveaway has already finished");
  });

  it("rejects an invalid duration", async () => {
    const result = await invoke("giveaway", "start", ADMIN, {
      channel: GENERAL,
      title: "Diamonds",
      prize: "64 diamonds",
      winners: 1,
      duration: "31d",
    });
    expect(result.text).toContain("must not exceed 30d");
  });
});

describe("/level and general commands", () => {
  it("shows a rank and the leaderboard", async () => {
    const empty = await invoke("level", "rank", MEMBER);
    expect(empty.embeds[0]?.title).toBe("No level yet");

    await ctx.engagement.handleMessage(MEMBER, false);
    const rank = await invoke("level", "rank", MEMBER);
    expect(rank.embeds[0]?.title).toMatch(/^Level \d+$/);
    expect(rank.last?.ephemeral).toBe(false);

    const leaderboard = await invoke("level", "leaderboard", MEMBER);
    expect(leaderboard.embeds[0]?.description).toContain(`**1.** <@${MEMBER}>`);
  });

  it("lists only the commands the caller may use", async () => {
    const member = await invoke("help", null, MEMBER);
    expect(member.embeds[0]?.description).toContain("**/ticket**");
    expect(member.embeds[0]?.description).not.toContain("**/mod**");
    expect(member.embeds[0]?.description).toContain("You do not hold any staff permissions");

    const moderator = await invoke("help", null, MOD);
    expect(moderator.embeds[0]?.description).toContain("**/mod**");
    expect(moderator.embeds[0]?.description).not.toContain("`ban`");
    expect(moderator.embeds[0]?.description).toContain("Your permissions:");

    const owner = await invoke("help", null, OWNER);
    expect(owner.embeds[0]?.description).toContain("`ban`");
    expect(owner.embeds[0]?.description).toContain("**/security**");
  });

  it("registers tenant-scoped /admin and the full-name /moderation alias", async () => {
    const denied = await invoke("admin", "members", MEMBER);
    expect(denied.text).toContain("Manage tenant administrators");
    const roster = await invoke("admin", "members", OWNER);
    expect(roster.embeds[0]?.title).toBe("This server's staff");
    expect(roster.embeds[0]?.description).toContain(`<@${OWNER}>`);

    const alias = await invoke("moderation", "warn", MOD, { user: OTHER, reason: "Alias command test" });
    expect(alias.embeds[0]?.title).toBe("Warning #1");
  });

  it("enforces a tenant feature override before a slash-command handler runs", async () => {
    const tenantId = await requireTenantId(ctx.db);
    await setTenantEntitlementOverride(ctx.db, {
      tenantId,
      feature: "minecraft.monitoring",
      enabled: false,
      limitValue: null,
      reason: "integration test",
      grantedBy: OWNER,
    });
    const blocked = await invoke("mc", "list", MOD);
    expect(blocked.text).toContain("Minecraft Java server monitoring is not included");
  });

  it("shows tenant plan and persisted entitlement state without exposing platform scope", async () => {
    const result = await invoke("guardian", null, MEMBER);
    expect(result.embeds[0]?.title).toBe("Minecraft Guardian");
    expect(result.embeds[0]?.description).toContain("**Plan:**");
    expect(result.embeds[0]?.description).toContain("**Server status:** active");
    expect(result.embeds[0]?.description).toContain("Enabled capabilities");
    expect(result.embeds[0]?.description).not.toContain("tenantId");
  });

  it("shows component health to staff with system.view", async () => {
    expect((await invoke("status", null, MEMBER)).text).toContain("**View system health**");
    const empty = await invoke("status", null, ADMIN);
    expect(empty.embeds[0]?.description).toBe("No component has reported its health yet.");

    await db.insert(systemHealth).values({
      component: "worker",
      status: "healthy",
      message: "queues idle",
      lastHeartbeatAt: new Date(),
    });
    await db.insert(systemHealth).values({ component: "bot", status: "down", lastHeartbeatAt: new Date() });
    const result = await invoke("status", null, ADMIN);
    expect(result.embeds[0]?.description).toContain("**worker**: healthy - queues idle");
    expect(result.embeds[0]?.description).toContain("**bot**: down");
    expect(result.embeds[0]?.color).toBe(0xef4444);
  });
});
