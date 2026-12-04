import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { auditLogs, lockdownSnapshots, type Database } from "@guardian/database";
import { LockdownConfigSchema, LockdownRestoreError, LockdownService } from "@guardian/security";
import { createLogger } from "@guardian/shared";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const ADMIN = "200000000000000002";
const GUILD = "900000000000000001";
const STAFF_ROLE = "910000000000000001";
const UNVERIFIED_ROLE = "910000000000000002";
const OTHER_ROLE = "910000000000000003";

const GENERAL = "920000000000000001";
const ANNOUNCEMENTS = "920000000000000002";
const FORUM = "920000000000000003";
const VOICE = "920000000000000004";
const STAFF_CHAT = "920000000000000005";

const DENIED = [
  "ViewChannel",
  "SendMessages",
  "AddReactions",
  "AttachFiles",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
];

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let service: LockdownService;

const logger = createLogger({ service: "lockdown-test", level: "fatal" });

function overwrite(channelId: string, targetId: string) {
  const entry = discord.channels.get(channelId)?.overwrites.find((item) => item.id === targetId);
  // Permission order is not significant.
  return entry ? { ...entry, allow: [...entry.allow].sort(), deny: [...entry.deny].sort() } : undefined;
}

const sorted = (names: string[]): string[] => [...names].sort();

function setupChannels(): void {
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
  discord.addChannel({
    id: GENERAL,
    name: "general",
    type: 0,
    overwrites: [
      { id: GUILD, type: "role", allow: ["ViewChannel"], deny: ["SendMessages", "EmbedLinks"] },
      { id: OTHER_ROLE, type: "role", allow: ["SendMessages"], deny: [] },
    ],
  });
  discord.addChannel({ id: ANNOUNCEMENTS, name: "announcements", type: 5 });
  discord.addChannel({ id: FORUM, name: "forum", type: 15 });
  discord.addChannel({
    id: VOICE,
    name: "voice",
    type: 2,
    overwrites: [{ id: GUILD, type: "role", allow: ["Connect"], deny: [] }],
  });
  discord.addChannel({ id: STAFF_CHAT, name: "staff-chat", type: 0 });
  service = new LockdownService(
    db,
    discord,
    logger,
    new NotificationRouter({ db, notifications: new NotificationService(db, discord, logger), logger }),
  );
}

const config = LockdownConfigSchema.parse({
  restrictUnverified: true,
  readOnlyForAll: false,
  managedChannelIds: [],
  exemptRoleIds: [STAFF_ROLE],
});

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  setupChannels();
});

describe("lockdown activation", () => {
  it("captures previous permissions, restricts members and keeps staff access", async () => {
    const result = await service.activate({
      guildId: GUILD,
      reason: "join flood",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });

    expect(result.alreadyActive).toBe(false);
    expect(result.failed).toBe(0);
    // 4 managed channels x 3 targets
    expect(result.applied).toBe(12);

    const everyone = overwrite(GENERAL, GUILD);
    expect(everyone?.deny).toEqual(expect.arrayContaining(DENIED));
    expect(everyone?.allow).not.toContain("ViewChannel");
    // Unmanaged permissions are left alone.
    expect(everyone?.deny).toContain("EmbedLinks");

    const staff = overwrite(GENERAL, STAFF_ROLE);
    expect(staff?.allow).toEqual(expect.arrayContaining(["ViewChannel", "SendMessages"]));
    expect(staff?.deny).toEqual([]);

    const unverified = overwrite(GENERAL, UNVERIFIED_ROLE);
    expect(unverified?.deny).toEqual(expect.arrayContaining(DENIED));

    // Unrelated roles and non-text channels are untouched.
    expect(overwrite(GENERAL, OTHER_ROLE)).toEqual({
      id: OTHER_ROLE,
      type: "role",
      allow: ["SendMessages"],
      deny: [],
    });
    expect(overwrite(VOICE, GUILD)).toEqual({ id: GUILD, type: "role", allow: ["Connect"], deny: [] });
    void sorted;
    expect(discord.callsTo("setChannelOverwrite").some((call) => call.args[0] === VOICE)).toBe(false);

    const snapshot = await db.query.lockdownSnapshots.findFirst({
      where: eq(lockdownSnapshots.guildId, GUILD),
    });
    expect(snapshot?.status).toBe("active");
    expect(snapshot?.overwrites).toHaveLength(12);
    const generalEveryone = snapshot?.overwrites.find(
      (entry) => entry.channelId === GENERAL && entry.targetId === GUILD,
    );
    expect(generalEveryone?.previous).toEqual({
      exists: true,
      allow: ["ViewChannel"],
      deny: ["SendMessages"],
    });

    const audit = await db.query.auditLogs.findFirst({
      where: eq(auditLogs.action, "security.lockdown.activated"),
    });
    expect(audit?.result).toBe("success");
  });

  it("is idempotent while a lockdown is active", async () => {
    await service.activate({
      guildId: GUILD,
      reason: "first",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    const callsAfterFirst = discord.callsTo("setChannelOverwrite").length;
    const again = await service.activate({
      guildId: GUILD,
      reason: "second",
      actorId: ADMIN,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    expect(again.alreadyActive).toBe(true);
    expect(again.applied).toBe(0);
    expect(discord.callsTo("setChannelOverwrite")).toHaveLength(callsAfterFirst);
    const rows = await db.query.lockdownSnapshots.findMany({ where: eq(lockdownSnapshots.guildId, GUILD) });
    expect(rows).toHaveLength(1);
  });

  it("keeps the snapshot when Discord rejects some overwrites", async () => {
    discord.failures.set("setChannelOverwrite", new Error("Missing Permissions"));
    const result = await service.activate({
      guildId: GUILD,
      reason: "partial",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    expect(result.failed).toBe(12);
    expect(result.applied).toBe(0);
    const snapshot = await db.query.lockdownSnapshots.findFirst({
      where: eq(lockdownSnapshots.guildId, GUILD),
    });
    expect(snapshot?.status).toBe("active");
    expect(snapshot?.overwrites).toHaveLength(12);
    const audit = await db.query.auditLogs.findFirst({
      where: eq(auditLogs.action, "security.lockdown.activated"),
    });
    expect(audit?.result).toBe("failure");
  });

  it("only manages the configured channels when a list is given", async () => {
    const limited = LockdownConfigSchema.parse({ managedChannelIds: [GENERAL], exemptRoleIds: [] });
    const result = await service.activate({
      guildId: GUILD,
      reason: "limited",
      actorId: OWNER,
      config: limited,
    });
    // One target (@everyone) on one channel; no exempt roles were configured.
    expect(result.applied).toBe(1);
    expect(overwrite(ANNOUNCEMENTS, GUILD)).toBeUndefined();
    expect(overwrite(GENERAL, GUILD)?.deny).toEqual(expect.arrayContaining(DENIED));
  });
});

describe("lockdown release", () => {
  it("restores the exact pre-lockdown permissions", async () => {
    await service.activate({
      guildId: GUILD,
      reason: "flood",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    const release = await service.release({ guildId: GUILD, actorId: OWNER, reason: "raid over" });

    expect(release.released).toBe(true);
    expect(release.failed).toBe(0);
    expect(overwrite(GENERAL, GUILD)).toEqual({
      id: GUILD,
      type: "role",
      allow: ["ViewChannel"],
      deny: sorted(["SendMessages", "EmbedLinks"]),
    });
    // Overwrites created by the lockdown are removed again.
    expect(overwrite(GENERAL, STAFF_ROLE)).toBeUndefined();
    expect(overwrite(GENERAL, UNVERIFIED_ROLE)).toBeUndefined();
    expect(discord.channels.get(ANNOUNCEMENTS)?.overwrites).toEqual([]);
    expect(discord.channels.get(FORUM)?.overwrites).toEqual([]);
    expect(overwrite(GENERAL, OTHER_ROLE)).toEqual({
      id: OTHER_ROLE,
      type: "role",
      allow: ["SendMessages"],
      deny: [],
    });

    const snapshot = await db.query.lockdownSnapshots.findFirst({
      where: eq(lockdownSnapshots.guildId, GUILD),
    });
    expect(snapshot?.status).toBe("released");
    expect(snapshot?.releasedBy).toBe(OWNER);
    const audit = await db.query.auditLogs.findFirst({
      where: eq(auditLogs.action, "security.lockdown.released"),
    });
    expect(audit?.result).toBe("success");
  });

  it("does nothing when no lockdown is active", async () => {
    const release = await service.release({ guildId: GUILD, actorId: OWNER, reason: "nothing to do" });
    expect(release).toEqual({ restored: 0, failed: 0, released: false, snapshot: null });
  });

  it("stays active when a restore fails and can be retried", async () => {
    await service.activate({
      guildId: GUILD,
      reason: "flood",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    discord.failures.set("setChannelOverwrite", new Error("Missing Permissions"));
    await expect(
      service.release({ guildId: GUILD, actorId: OWNER, reason: "attempt 1" }),
    ).rejects.toBeInstanceOf(LockdownRestoreError);
    const active = await db.query.lockdownSnapshots.findFirst({
      where: eq(lockdownSnapshots.guildId, GUILD),
    });
    expect(active?.status).toBe("active");
    expect(active?.releasedAt).toBeNull();

    discord.failures.delete("setChannelOverwrite");
    const retry = await service.release({ guildId: GUILD, actorId: OWNER, reason: "attempt 2" });
    expect(retry.released).toBe(true);
    expect(overwrite(GENERAL, GUILD)).toEqual({
      id: GUILD,
      type: "role",
      allow: ["ViewChannel"],
      deny: sorted(["SendMessages", "EmbedLinks"]),
    });
  });

  it("can be activated again after release", async () => {
    await service.activate({
      guildId: GUILD,
      reason: "one",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    await service.release({ guildId: GUILD, actorId: OWNER, reason: "over" });
    const second = await service.activate({
      guildId: GUILD,
      reason: "two",
      actorId: OWNER,
      config,
      unverifiedRoleId: UNVERIFIED_ROLE,
    });
    expect(second.alreadyActive).toBe(false);
    expect(overwrite(GENERAL, GUILD)?.deny).toEqual(expect.arrayContaining(DENIED));
  });
});
