import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createDatabase,
  currentGuildId,
  ensureTenant,
  runWithTenant,
  setTenantEntitlementOverride,
  setTenantStatus,
  type Database,
} from "@guardian/database";
import { ChannelDirectory, NotificationRouter, NotificationService } from "@guardian/notifications";
import { EntitlementService } from "@guardian/permissions";
import { createLogger, DISCORD_PERMISSION, type DiscordGateway } from "@guardian/shared";
import { BotRuntime } from "../../apps/bot/src/runtime.js";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import {
  createTestDatabase,
  TEST_TENANT_ID,
  TEST_TENANT_GUILD_ID,
  type TestDatabase,
} from "../helpers/postgres.js";

const guildB = "900000000000000002";
const channelA = "910000000000000001";
const channelB = "910000000000000002";
const owner = "100000000000000001";
const logger = createLogger({ service: "tenant-notifications-test", level: "fatal" });
let testDb: TestDatabase;
let db: Database;
let botCatalogDb: Database;
let closeBotCatalogDb: (() => Promise<void>) | undefined;
let tenantB: string;
let a: FakeDiscordGateway;
let b: FakeDiscordGateway;
let gateway: DiscordGateway;
let router: NotificationRouter;
let directory: ChannelDirectory;
let clock: number;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  const botUrl = new URL(testDb.url);
  botUrl.username = "guardian_bot";
  botUrl.password = "guardian_bot_test_only";
  const restrictedBot = createDatabase({
    connectionString: botUrl.toString(),
    max: 2,
    applicationName: "guardian-bot-catalog-test",
  });
  botCatalogDb = restrictedBot.db;
  closeBotCatalogDb = () => restrictedBot.close();
});
afterAll(async () => {
  await closeBotCatalogDb?.();
  await testDb.stop();
});
beforeEach(async () => {
  await testDb.reset();
  tenantB = (await ensureTenant(db, { guildId: guildB, name: "B", guildOwnerDiscordId: owner })).tenant.id;
  a = new FakeDiscordGateway({
    id: TEST_TENANT_GUILD_ID,
    name: "A",
    ownerId: owner,
    memberCount: 1,
    iconUrl: null,
  });
  b = new FakeDiscordGateway({ id: guildB, name: "B", ownerId: owner, memberCount: 1, iconUrl: null });
  a.addChannel({ id: channelA, name: "a", type: 0 });
  b.addChannel({ id: channelB, name: "b", type: 0 });
  for (const fake of [a, b]) {
    fake.addMember({
      user: {
        id: "999999999999999999",
        username: "Guardian",
        globalName: null,
        discriminator: null,
        avatarUrl: null,
        bot: true,
      },
      nick: null,
      roleIds: [],
      joinedAt: null,
      communicationDisabledUntil: null,
      pending: false,
    });
    fake.roles.set(fake.guild.id, {
      id: fake.guild.id,
      name: "everyone",
      position: 0,
      managed: false,
      mentionable: false,
      hoist: false,
      color: 0,
      permissions: [
        DISCORD_PERMISSION.VIEW_CHANNEL,
        DISCORD_PERMISSION.SEND_MESSAGES,
        DISCORD_PERMISSION.EMBED_LINKS,
      ],
    });
  }
  gateway = new Proxy({} as DiscordGateway, {
    get(_target, key) {
      const fake = currentGuildId() === guildB ? b : a;
      const value = Reflect.get(fake, key);
      return typeof value === "function" ? value.bind(fake) : value;
    },
  });
  clock = 0;
  const notifications = new NotificationService(db, gateway, logger);
  router = new NotificationRouter({ db, notifications, logger, cacheTtlMs: 100, now: () => new Date(clock) });
  directory = new ChannelDirectory({ db, discord: gateway, logger });
});

const scopeA = <T>(fn: () => T): T =>
  runWithTenant({ tenantId: TEST_TENANT_ID, guildId: TEST_TENANT_GUILD_ID }, fn);
const scopeB = <T>(fn: () => T): T => runWithTenant({ tenantId: tenantB, guildId: guildB }, fn);

describe("tenant notification boundaries", () => {
  it("routes two tenants independently through cache hits, changes and expiration", async () => {
    await scopeA(() => router.set("security.raid_alert", { enabled: true, channelId: channelA }, owner));
    await scopeB(() => router.set("security.raid_alert", { enabled: true, channelId: channelB }, owner));
    for (let i = 0; i < 3; i++) {
      if (i === 2) clock += 101;
      await Promise.all([
        scopeA(() =>
          router.dispatch({ category: "security.raid_alert", dedupeKey: `a${i}`, payload: { content: "A" } }),
        ),
        scopeB(() =>
          router.dispatch({ category: "security.raid_alert", dedupeKey: `b${i}`, payload: { content: "B" } }),
        ),
      ]);
    }
    await scopeA(() => router.set("security.raid_alert", { enabled: false, channelId: channelA }, owner));
    expect(
      (
        await scopeA(() =>
          router.dispatch({ category: "security.raid_alert", dedupeKey: "disabled", payload: {} }),
        )
      ).status,
    ).toBe("disabled");
    expect((await scopeB(() => router.get("security.raid_alert"))).channelId).toBe(channelB);
    expect(a.messages.map((m) => m.channelId)).toEqual([channelA, channelA, channelA]);
    expect(b.messages.map((m) => m.channelId)).toEqual([channelB, channelB, channelB]);
  });

  it("isolates snapshots and rejects foreign or deleted channels even after caching", async () => {
    const [sa, sb] = await Promise.all([
      scopeA(() => directory.snapshot()),
      scopeB(() => directory.snapshot()),
    ]);
    expect(sa.guild.id).toBe(TEST_TENANT_GUILD_ID);
    expect(sb.guild.id).toBe(guildB);
    await expect(
      scopeB(() => directory.validateDestination(channelA, { sensitive: false })),
    ).rejects.toThrow();
    expect(
      (await scopeB(() => directory.validateDestination(channelB, { sensitive: false })).catch(() => null))
        ?.id,
    ).toBe(channelB);
    b.channels.delete(channelB);
    await expect(
      scopeB(() => directory.validateDestination(channelB, { sensitive: false })),
    ).rejects.toThrow();
  });

  it("does not deliver pending notifications while suspended", async () => {
    const notifications = new NotificationService(db, gateway, logger);
    const row = await scopeA(() =>
      notifications.reserve({
        kind: "test",
        dedupeKey: "pending-suspended",
        channelId: channelA,
        payload: {},
      }),
    );
    if (!row.id) throw new Error("missing delivery");
    await setTenantStatus(db, TEST_TENANT_ID, { status: "suspended", actorId: owner });
    expect(await scopeA(() => notifications.deliver(row.id!))).toBe(false);
    expect(a.messages).toHaveLength(0);
    await setTenantStatus(db, TEST_TENANT_ID, { status: "active", actorId: owner });
    expect(await scopeA(() => notifications.deliver(row.id!))).toBe(true);
    expect(a.messages).toHaveLength(1);
  });

  it("does not send an override to a different guild or let another tenant retry it", async () => {
    const result = await scopeA(() =>
      router.dispatch({
        category: "security.raid_alert",
        channelOverride: channelB,
        dedupeKey: "foreign",
        payload: { content: "secret" },
      }),
    );
    expect(result.status).toBe("failed");
    if (!result.id) throw new Error("missing delivery");
    const notifications = new NotificationService(db, gateway, logger);
    await expect(scopeB(() => notifications.retry(result.id!))).rejects.toThrow("Notification not found");
    expect(b.messages).toHaveLength(0);
  });
});

describe("entitlements and runtime", () => {
  it("rejects disabled server slots regardless of limit and respects enabled limits", async () => {
    const service = new EntitlementService(db);
    for (const limitValue of [null, 0, 2]) {
      await setTenantEntitlementOverride(db, {
        tenantId: TEST_TENANT_ID,
        feature: "minecraft.servers",
        enabled: false,
        limitValue,
        grantedBy: owner,
      });
      await expect(service.assertCanAddMinecraftServer(TEST_TENANT_ID)).rejects.toThrow();
    }
    for (const limitValue of [null, 2]) {
      await setTenantEntitlementOverride(db, {
        tenantId: TEST_TENANT_ID,
        feature: "minecraft.servers",
        enabled: true,
        limitValue,
        grantedBy: owner,
      });
      await expect(service.assertCanAddMinecraftServer(TEST_TENANT_ID)).resolves.toBeUndefined();
    }
    await setTenantEntitlementOverride(db, {
      tenantId: TEST_TENANT_ID,
      feature: "minecraft.servers",
      enabled: true,
      limitValue: 0,
      grantedBy: owner,
    });
    await expect(service.assertCanAddMinecraftServer(TEST_TENANT_ID)).rejects.toThrow();
  });

  it("stops returning a cached bot runtime after suspension and resumes after reactivation", async () => {
    const runtime = new BotRuntime({
      db,
      catalogDb: botCatalogDb,
      discord: gateway,
      logger,
      ownerDiscordId: owner,
      publicBaseUrl: "https://example.com",
      expectedHostname: "example.com",
      botUserId: "999999999999999999",
      messageContentIntent: false,
    });
    expect(await runtime.contextFor(TEST_TENANT_GUILD_ID)).not.toBeNull();
    await setTenantStatus(db, TEST_TENANT_ID, { status: "suspended", actorId: owner });
    let called = false;
    expect(
      await runtime.handle(TEST_TENANT_GUILD_ID, async () => {
        called = true;
      }),
    ).toBe(false);
    expect(called).toBe(false);
    await setTenantStatus(db, TEST_TENANT_ID, { status: "active", actorId: owner });
    expect(await runtime.contextFor(TEST_TENANT_GUILD_ID)).not.toBeNull();
  });
});
