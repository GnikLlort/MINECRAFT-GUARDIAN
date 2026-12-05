import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { notificationDeliveries, type Database } from "@guardian/database";
import { EMBED_COLORS, NotificationService, buildEmbed, channelMention, pruneNotificationDeliveries, userMention } from "@guardian/notifications";
import { ExternalServiceError, createLogger } from "@guardian/shared";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, TEST_TENANT_ID, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const GUILD = "900000000000000001";
const CHANNEL = "910000000000000002";

const logger = createLogger({ service: "notifications-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let notifications: NotificationService;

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
  discord.addChannel({ id: CHANNEL, name: "alerts", type: 0 });
  notifications = new NotificationService(db, discord, logger);
});

function rowFor(dedupeKey: string) {
  return db.query.notificationDeliveries.findFirst({ where: eq(notificationDeliveries.dedupeKey, dedupeKey) });
}

describe("formatting helpers", () => {
  it("builds embeds with defaults and Discord limits", () => {
    const embed = buildEmbed({
      title: "T".repeat(300),
      description: "D".repeat(5000),
      fields: Array.from({ length: 30 }, (_, index) => ({ name: `n${index}`, value: "v".repeat(2000) })),
      timestamp: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(embed.title).toHaveLength(256);
    expect(embed.description).toHaveLength(4096);
    expect(embed.fields).toHaveLength(25);
    expect(embed.fields?.[0]?.value).toHaveLength(1024);
    expect(embed.color).toBe(EMBED_COLORS.info);
    expect(embed.timestamp).toBe("2026-01-01T00:00:00.000Z");
    expect(embed.footer).toEqual({ text: "Minecraft Guardian" });
    expect(buildEmbed({ title: "x", color: EMBED_COLORS.danger, footer: "Custom", thumbnailUrl: "https://example/i.png" })).toMatchObject({
      color: EMBED_COLORS.danger,
      footer: { text: "Custom" },
      thumbnail: { url: "https://example/i.png" },
    });
    expect(userMention(OWNER)).toBe("<@100000000000000001>");
    expect(channelMention(CHANNEL)).toBe("<#910000000000000002>");
  });
});

describe("NotificationService.send", () => {
  it("delivers immediately and records the message", async () => {
    const result = await notifications.send({
      kind: "minecraft.offline",
      dedupeKey: "offline:server-1",
      channelId: CHANNEL,
      payload: { content: "Server is down" },
    });
    expect(result).toEqual({ id: expect.any(String), deduplicated: false, delivered: true });
    const row = await rowFor("offline:server-1");
    expect(row).toMatchObject({ kind: "minecraft.offline", status: "sent", attempts: 1, errorMessage: null });
    expect(row?.messageId).toBe("message-1");
    expect(row?.sentAt).toBeInstanceOf(Date);
    expect(discord.messages).toHaveLength(1);
    expect(discord.messages[0]?.payload).toEqual({ content: "Server is down" });
  });

  it("sends the same dedupe key only once", async () => {
    const request = { kind: "raid", dedupeKey: "raid:1", channelId: CHANNEL, payload: { content: "Raid" } };
    await notifications.send(request);
    const second = await notifications.send(request);
    expect(second).toEqual({ id: null, deduplicated: true, delivered: false });
    expect(await db.select().from(notificationDeliveries)).toHaveLength(1);
    expect(discord.messages).toHaveLength(1);
  });

  it("keeps a transient failure pending and succeeds on retry", async () => {
    discord.failures.set("sendChannelMessage", new ExternalServiceError("Rate limited"));
    const result = await notifications.send({ kind: "raid", dedupeKey: "raid:2", channelId: CHANNEL, payload: { content: "Raid" } });
    expect(result.delivered).toBe(false);
    const pending = await rowFor("raid:2");
    expect(pending).toMatchObject({ status: "pending", attempts: 1, errorMessage: "Rate limited" });
    expect(pending?.messageId).toBeNull();

    discord.failures.delete("sendChannelMessage");
    expect(await notifications.deliver(pending?.id ?? "")).toBe(true);
    const sent = await rowFor("raid:2");
    expect(sent).toMatchObject({ status: "sent", attempts: 2, errorMessage: null });
  });

  it("fails permanently when the channel no longer exists", async () => {
    const result = await notifications.send({ kind: "raid", dedupeKey: "raid:3", channelId: "910000000000000099", payload: { content: "Raid" } });
    expect(result.delivered).toBe(false);
    const row = await rowFor("raid:3");
    expect(row?.status).toBe("failed");
    expect(row?.attempts).toBe(1);
    // A failed row is terminal, even after the channel comes back.
    discord.addChannel({ id: "910000000000000099", name: "restored", type: 0 });
    expect(await notifications.deliver(row?.id ?? "")).toBe(false);
    expect((await rowFor("raid:3"))?.attempts).toBe(1);
  });

  it("stops after the maximum number of attempts", async () => {
    const limited = new NotificationService(db, discord, logger, 2);
    discord.failures.set("sendChannelMessage", new ExternalServiceError("Rate limited"));
    await limited.send({ kind: "raid", dedupeKey: "raid:4", channelId: CHANNEL, payload: { content: "Raid" } });
    const row = await rowFor("raid:4");
    expect(await limited.deliver(row?.id ?? "")).toBe(false);
    expect((await rowFor("raid:4"))).toMatchObject({ status: "failed", attempts: 2 });
    expect(await limited.deliver(row?.id ?? "")).toBe(false);
    expect(discord.callsTo("sendChannelMessage")).toHaveLength(2);
  });

  it("treats unknown and already sent rows as delivered", async () => {
    expect(await notifications.deliver("00000000-0000-4000-8000-000000000000")).toBe(true);
    const result = await notifications.send({ kind: "raid", dedupeKey: "raid:5", channelId: CHANNEL, payload: {} });
    expect(await notifications.deliver(result.id ?? "")).toBe(true);
    expect(discord.callsTo("sendChannelMessage")).toHaveLength(1);
  });
});

describe("NotificationService.deliverPending", () => {
  it("retries only pending rows that are old enough and below the attempt limit", async () => {
    const old = new Date(Date.now() - 60_000);
    await db.insert(notificationDeliveries).values([
      { tenantId: TEST_TENANT_ID, dedupeKey: "old", kind: "k", channelId: CHANNEL, payload: { content: "old" }, createdAt: old },
      { tenantId: TEST_TENANT_ID, dedupeKey: "fresh", kind: "k", channelId: CHANNEL, payload: { content: "fresh" } },
      { tenantId: TEST_TENANT_ID, dedupeKey: "exhausted", kind: "k", channelId: CHANNEL, payload: { content: "exhausted" }, attempts: 5, createdAt: old },
      { tenantId: TEST_TENANT_ID, dedupeKey: "done", kind: "k", channelId: CHANNEL, payload: { content: "done" }, status: "sent", createdAt: old },
    ]);
    expect(await notifications.deliverPending()).toBe(1);
    expect((await rowFor("old"))?.status).toBe("sent");
    expect((await rowFor("fresh"))?.status).toBe("pending");
    expect((await rowFor("exhausted"))?.status).toBe("pending");
    expect(discord.messages.map((message) => message.payload.content)).toEqual(["old"]);
    expect(await notifications.deliverPending()).toBe(0);
  });
});

describe("pruneNotificationDeliveries", () => {
  it("removes finished rows older than the cutoff and keeps pending ones", async () => {
    const old = new Date(Date.now() - 90 * 86_400_000);
    await db.insert(notificationDeliveries).values([
      { tenantId: TEST_TENANT_ID, dedupeKey: "sent-old", kind: "k", channelId: CHANNEL, payload: {}, status: "sent", createdAt: old },
      { tenantId: TEST_TENANT_ID, dedupeKey: "failed-old", kind: "k", channelId: CHANNEL, payload: {}, status: "failed", createdAt: old },
      { tenantId: TEST_TENANT_ID, dedupeKey: "pending-old", kind: "k", channelId: CHANNEL, payload: {}, createdAt: old },
      { tenantId: TEST_TENANT_ID, dedupeKey: "sent-new", kind: "k", channelId: CHANNEL, payload: {}, status: "sent" },
    ]);
    const removed = await pruneNotificationDeliveries(db, new Date(Date.now() - 30 * 86_400_000));
    expect(removed).toBe(2);
    const remaining = await db.select().from(notificationDeliveries);
    expect(remaining.map((row) => row.dedupeKey).sort()).toEqual(["pending-old", "sent-new"]);
  });
});
