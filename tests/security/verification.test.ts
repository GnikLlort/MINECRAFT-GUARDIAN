import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  SettingsRepository,
  auditLogs,
  createRaidIncident,
  memberVerification,
  quarantineRecords,
  securityEvents,
  verificationAttempts,
  verificationSessions,
  type Database,
} from "@guardian/database";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { bootstrapOwner } from "@guardian/permissions";
import { SecurityConfigService, VerificationService, type SubmitResult } from "@guardian/security";
import { ForbiddenError, createLogger } from "@guardian/shared";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const GUILD = "900000000000000001";
const NEW_MEMBER_ROLE = "910000000000000001";
const VERIFIED_ROLE = "910000000000000002";
const QUARANTINE_ROLE = "910000000000000003";
const STAFF_CHANNEL = "920000000000000001";
const FALLBACK_CHANNEL = "920000000000000002";
const BOB = "300000000000000004";

/** Every test uses a fresh member so per-member rate limits never interfere. */
let memberCounter = 0;
function newMember(): string {
  memberCounter += 1;
  return `300000000000${String(memberCounter).padStart(5, "0")}`;
}

const NOW = new Date("2026-12-03T12:00:00Z");
const TWO_YEARS_MS = 730 * 24 * 3_600_000;

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let service: VerificationService;
let settings: SettingsRepository;
let config: SecurityConfigService;
let turnstileBehaviour: (body: Record<string, string>) => Response | Promise<Response>;

const logger = createLogger({ service: "verification-test", level: "fatal" });

function tokenFrom(url: string): string {
  const token = url.split("/verify/")[1];
  if (!token) throw new Error(`No token in ${url}`);
  return token;
}

function joinInput(discordId: string, overrides: Partial<Parameters<VerificationService["handleMemberJoin"]>[0]> = {}) {
  return {
    discordId,
    username: "Steve",
    globalName: "Steve",
    avatarUrl: "https://cdn.discordapp.com/avatars/1/a.png",
    hasCustomAvatar: true,
    accountCreatedAt: new Date(NOW.getTime() - TWO_YEARS_MS),
    joinedAt: NOW,
    ...overrides,
  };
}

async function currentSessionId(discordId: string): Promise<string> {
  const rows = await db.query.verificationSessions.findMany({ where: eq(verificationSessions.discordId, discordId) });
  const open = rows.filter((row) => row.status === "pending" || row.status === "oauth_completed");
  const latest = open.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  if (!latest) throw new Error(`No open session for ${discordId}`);
  return latest.id;
}

/** Cloudflare answers with the cdata the widget was configured with. */
async function turnstileSuccess(_body: Record<string, string>): Promise<Response> {
  const session = await db.query.verificationSessions.findFirst({
    where: eq(verificationSessions.tokenHash, createHash("sha256").update(tokenFromUrl).digest("hex")),
  });
  return new Response(
    JSON.stringify({
      success: true,
      challenge_ts: new Date(Date.now() - 2_000).toISOString(),
      hostname: "guardian.example.com",
      action: "discord_verification",
      cdata: session?.id ?? null,
      "error-codes": [],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

// The token currently being submitted; set by `submit`.
let tokenFromUrl = "";

async function submit(token: string, turnstileToken: string): Promise<SubmitResult> {
  tokenFromUrl = token;
  return service.submitCaptcha({ token, turnstileToken, remoteIp: "203.0.113.10", userAgent: "vitest" });
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
  await bootstrapOwner(db, { ownerDiscordId: OWNER, discordGuildId: GUILD }, { actor: "system" });

  discord = new FakeDiscordGateway({ id: GUILD, name: "Test Guild", ownerId: OWNER, memberCount: 5, iconUrl: null });
  discord.addChannel({ id: STAFF_CHANNEL, name: "staff-alerts", type: 0 });
  discord.addChannel({ id: FALLBACK_CHANNEL, name: "verification", type: 0 });

  settings = new SettingsRepository(db, 0);
  config = new SecurityConfigService(settings, db);
  await config.update(
    "verification",
    {
      newMemberRoleId: NEW_MEMBER_ROLE,
      verifiedRoleId: VERIFIED_ROLE,
      staffAlertChannelId: STAFF_CHANNEL,
      fallbackChannelId: FALLBACK_CHANNEL,
      sessionTtlMinutes: 60,
      maxAttempts: 3,
    },
    OWNER,
  );
  await config.update("quarantine", { roleId: QUARANTINE_ROLE }, OWNER);

  turnstileBehaviour = turnstileSuccess;
  service = new VerificationService({
    db,
    discord,
    settings,
    dispatcher: new NotificationRouter({ db, notifications: new NotificationService(db, discord, logger), logger }),
    logger,
    ownerDiscordId: OWNER,
    publicBaseUrl: "https://guardian.example.com",
    turnstileSecretKey: "0x4AAAAAAABkMYinukE8nzY",
    expectedHostname: "guardian.example.com",
    fetchImpl: async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, string>;
      return turnstileBehaviour(body);
    },
    now: () => new Date(),
  });
});

afterAll(async () => {
  await testDb.stop();
});

describe("member join", () => {
  it("restricts a new member and sends a personal verification link", async () => {
    const ALICE = newMember();
    const result = await service.handleMemberJoin(joinInput(ALICE));
    expect(result.outcome).toBe("verification_required");
    if (result.outcome !== "verification_required") throw new Error("unreachable");
    expect(result.verificationUrl).toMatch(/^https:\/\/guardian\.example\.com\/verify\/[\w-]{20,}$/);
    expect(result.dmDelivered).toBe(true);
    expect(discord.memberRoles.get(ALICE)?.has(NEW_MEMBER_ROLE)).toBe(true);
    expect(discord.memberRoles.get(ALICE)?.has(VERIFIED_ROLE)).toBe(false);

    const record = await db.query.memberVerification.findFirst({ where: eq(memberVerification.discordId, ALICE) });
    expect(record?.status).toBe("pending");
    const assessment = await db.query.riskAssessments.findFirst();
    expect(assessment?.context).toBe("join");
    const event = await db.query.securityEvents.findFirst({ where: eq(securityEvents.type, "member.join") });
    expect(event?.discordId).toBe(ALICE);
  });

  it("posts the link in the fallback channel when DMs are closed", async () => {
    const member = newMember();
    discord.dmsOpen = false;
    const result = await service.handleMemberJoin(joinInput(member));
    discord.dmsOpen = true;
    expect(result.outcome).toBe("verification_required");
    if (result.outcome !== "verification_required") throw new Error("unreachable");
    expect(result.dmDelivered).toBe(false);
    const posted = discord.messages.filter((message) => message.channelId === FALLBACK_CHANNEL);
    expect(posted).toHaveLength(1);
    expect(String(posted[0]?.payload.content)).toContain(result.verificationUrl);
  });

  it("does not verify bots", async () => {
    const result = await service.handleMemberJoin(joinInput(newMember(), { isBot: true }));
    expect(result.outcome).toBe("bot");
  });

  it("holds a medium-risk member for staff review instead of issuing a link", async () => {
    const MALLORY = newMember();
    const result = await service.handleMemberJoin(
      joinInput(MALLORY, {
        accountCreatedAt: new Date(Date.now() - 2 * 3_600_000),
        hasCustomAvatar: false,
        avatarUrl: null,
      }),
    );
    expect(result.outcome).toBe("staff_review");
    expect(discord.memberRoles.get(MALLORY)?.has(NEW_MEMBER_ROLE)).toBe(true);
    const sessions = await db.query.verificationSessions.findMany({ where: eq(verificationSessions.discordId, MALLORY) });
    expect(sessions).toHaveLength(0);
    expect(discord.messages.some((message) => message.channelId === STAFF_CHANNEL)).toBe(true);
  });

  it("quarantines a high-risk join without banning", async () => {
    await createRaidIncident(db, {
      guildId: GUILD,
      type: "join_flood",
      severity: "high",
      startedAt: new Date(),
      detectedBy: "system:test",
    });
    const risky = newMember();
    const result = await service.handleMemberJoin(
      joinInput(risky, {
        username: "xqzv99182",
        accountCreatedAt: new Date(Date.now() - 3_600_000),
        hasCustomAvatar: false,
        avatarUrl: null,
        joinedDuringJoinFlood: true,
      }),
    );
    expect(result.outcome).toBe("quarantined");
    expect(discord.memberRoles.get(risky)?.has(QUARANTINE_ROLE)).toBe(true);
    expect(discord.bans.has(risky)).toBe(false);
    expect(discord.callsTo("banMember")).toHaveLength(0);
    const quarantine = await db.query.quarantineRecords.findFirst({ where: eq(quarantineRecords.discordId, risky) });
    expect(quarantine?.status).toBe("active");
    const record = await db.query.memberVerification.findFirst({ where: eq(memberVerification.discordId, risky) });
    expect(record?.status).toBe("quarantined");
  });

  it("limits how many links a member can request per hour", async () => {
    const spammer = newMember();
    const outcomes: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      outcomes.push((await service.handleMemberJoin(joinInput(spammer))).outcome);
    }
    expect(outcomes).toEqual(["verification_required", "verification_required", "verification_required", "rate_limited"]);
  });
});

describe("verification link", () => {
  let token: string;
  let ALICE: string;

  beforeEach(async () => {
    ALICE = newMember();
    const result = await service.handleMemberJoin(joinInput(ALICE));
    if (result.outcome !== "verification_required") throw new Error("expected a verification link");
    token = tokenFrom(result.verificationUrl);
  });

  it("requires the Discord identity to be confirmed before the CAPTCHA", async () => {
    const result = await submit(token, "captcha-early");
    expect(result).toEqual({ ok: false, code: "identity_required" });
  });

  it("rejects a link opened by a different Discord account and revokes it", async () => {
    const mismatch = await service.completeOAuth({ token, discordUserId: BOB });
    expect(mismatch).toEqual({ ok: false, code: "identity_mismatch" });
    const event = await db.query.securityEvents.findFirst({
      where: eq(securityEvents.type, "verification.identity_mismatch"),
    });
    expect(event?.severity).toBe("high");
    const after = await service.completeOAuth({ token, discordUserId: ALICE });
    expect(after).toEqual({ ok: false, code: "closed" });
  });

  it("verifies the member after identity and CAPTCHA succeed", async () => {
    expect(await service.completeOAuth({ token, discordUserId: ALICE })).toEqual({ ok: true });
    const result = await submit(token, "captcha-ok");
    expect(result).toMatchObject({ ok: true, status: "verified" });
    expect(discord.memberRoles.get(ALICE)?.has(VERIFIED_ROLE)).toBe(true);
    expect(discord.memberRoles.get(ALICE)?.has(NEW_MEMBER_ROLE)).toBe(false);

    const record = await db.query.memberVerification.findFirst({ where: eq(memberVerification.discordId, ALICE) });
    expect(record?.status).toBe("verified");
    expect(record?.verificationMethod).toBe("captcha");
    const attempt = await db.query.verificationAttempts.findFirst({
      where: eq(verificationAttempts.turnstileTokenHash, createHash("sha256").update("captcha-ok").digest("hex")),
    });
    expect(attempt?.turnstileSuccess).toBe(true);
    expect(attempt?.hostname).toBe("guardian.example.com");
    expect(attempt?.action).toBe("discord_verification");
    expect(attempt?.cdata).toBe(await currentSessionIdOrClosed(ALICE));

    // The link cannot be used again.
    expect(await submit(token, "captcha-again")).toEqual({ ok: false, code: "closed" });
  });

  it("rejects a replayed CAPTCHA token", async () => {
    await service.completeOAuth({ token, discordUserId: ALICE });
    expect(await submit(token, "shared-token")).toMatchObject({ ok: true });

    const second = await service.handleMemberJoin(joinInput(BOB));
    if (second.outcome !== "verification_required") throw new Error("expected a verification link");
    const bobToken = tokenFrom(second.verificationUrl);
    await service.completeOAuth({ token: bobToken, discordUserId: BOB });
    const replay = await submit(bobToken, "shared-token");
    expect(replay).toEqual({ ok: false, code: "replayed" });
    const event = await db.query.securityEvents.findFirst({ where: eq(securityEvents.type, "verification.token_replay") });
    expect(event).toBeDefined();
    expect(discord.memberRoles.get(BOB)?.has(VERIFIED_ROLE)).toBe(false);
    void ALICE;
  });

  it("counts failed attempts and revokes the session at the limit", async () => {
    await service.completeOAuth({ token, discordUserId: ALICE });
    turnstileBehaviour = () =>
      new Response(JSON.stringify({ success: false, "error-codes": ["invalid-input-response"] }), { status: 200 });
    expect(await submit(token, "bad-1")).toMatchObject({ ok: false, code: "captcha_failed", attemptsLeft: 2 });
    expect(await submit(token, "bad-2")).toMatchObject({ ok: false, code: "captcha_failed", attemptsLeft: 1 });
    expect(await submit(token, "bad-3")).toMatchObject({ ok: false, code: "captcha_failed", attemptsLeft: 0 });
    expect(await submit(token, "bad-4")).toEqual({ ok: false, code: "closed" });
    const record = await db.query.memberVerification.findFirst({ where: eq(memberVerification.discordId, ALICE) });
    expect(record?.status).toBe("failed");
    expect(discord.memberRoles.get(ALICE)?.has(VERIFIED_ROLE)).toBe(false);
    turnstileBehaviour = turnstileSuccess;
  });

  it("rejects a token issued for another hostname or session", async () => {
    await service.completeOAuth({ token, discordUserId: ALICE });
    turnstileBehaviour = async () =>
      new Response(
        JSON.stringify({
          success: true,
          challenge_ts: new Date().toISOString(),
          hostname: "evil.example.net",
          action: "discord_verification",
          cdata: await currentSessionId(ALICE),
        }),
        { status: 200 },
      );
    expect(await submit(token, "wrong-host")).toMatchObject({ ok: false, code: "captcha_failed", reason: "hostname_mismatch" });

    turnstileBehaviour = () =>
      new Response(
        JSON.stringify({
          success: true,
          challenge_ts: new Date().toISOString(),
          hostname: "guardian.example.com",
          action: "discord_verification",
          cdata: "another-session",
        }),
        { status: 200 },
      );
    expect(await submit(token, "wrong-session")).toMatchObject({ ok: false, code: "captcha_failed", reason: "cdata_mismatch" });
    turnstileBehaviour = turnstileSuccess;
  });

  it("keeps the member restricted when Cloudflare is unavailable", async () => {
    await service.completeOAuth({ token, discordUserId: ALICE });
    turnstileBehaviour = () => {
      throw new TypeError("fetch failed");
    };
    const result = await submit(token, "unavailable-1");
    expect(result).toEqual({ ok: false, code: "unavailable" });
    expect(discord.memberRoles.get(ALICE)?.has(VERIFIED_ROLE)).toBe(false);
    expect(discord.memberRoles.get(ALICE)?.has(NEW_MEMBER_ROLE)).toBe(true);
    const event = await db.query.securityEvents.findFirst({
      where: eq(securityEvents.type, "verification.turnstile_unavailable"),
    });
    expect(event).toBeDefined();

    // The member can retry once Cloudflare recovers.
    turnstileBehaviour = turnstileSuccess;
    expect(await submit(token, "retry-ok")).toMatchObject({ ok: true, status: "verified" });
  });

  it("rejects an unknown link", async () => {
    expect(await submit("not-a-real-token", "x")).toEqual({ ok: false, code: "invalid_link" });
  });
});

async function currentSessionIdOrClosed(discordId: string): Promise<string | null> {
  const rows = await db.query.verificationSessions.findMany({ where: eq(verificationSessions.discordId, discordId) });
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]?.id ?? null;
}

describe("staff review and owner protection", () => {
  it("approves a held member and grants the verified role", async () => {
    const held = newMember();
    await service.handleMemberJoin(
      joinInput(held, { accountCreatedAt: new Date(Date.now() - 3_600_000), hasCustomAvatar: false, avatarUrl: null }),
    );
    const record = await service.review({ discordId: held, actorId: OWNER, decision: "approve", reason: "vouched in voice chat" });
    expect(record.status).toBe("verified");
    expect(discord.memberRoles.get(held)?.has(VERIFIED_ROLE)).toBe(true);
    expect(discord.memberRoles.get(held)?.has(NEW_MEMBER_ROLE)).toBe(false);
    const audit = await db.query.auditLogs.findFirst({ where: eq(auditLogs.action, "verification.review.approved") });
    expect(audit?.targetId).toBe(held);
  });

  it("denies a held member without granting access", async () => {
    const held = newMember();
    await service.handleMemberJoin(
      joinInput(held, { accountCreatedAt: new Date(Date.now() - 3_600_000), hasCustomAvatar: false, avatarUrl: null }),
    );
    const record = await service.review({ discordId: held, actorId: OWNER, decision: "deny", reason: "refused to verify" });
    expect(record.status).toBe("failed");
    expect(discord.memberRoles.get(held)?.has(VERIFIED_ROLE)).toBe(false);
  });

  it("never quarantines the owner", async () => {
    await service.handleMemberJoin(joinInput(OWNER));
    await expect(
      service.review({ discordId: OWNER, actorId: OWNER, decision: "quarantine", reason: "test" }),
    ).rejects.toThrow(ForbiddenError);
    expect(discord.memberRoles.get(OWNER)?.has(QUARANTINE_ROLE)).toBe(false);
  });

  it("restores a verified member on rejoin without a new session", async () => {
    const returning = newMember();
    const first = await service.handleMemberJoin(joinInput(returning));
    if (first.outcome !== "verification_required") throw new Error("expected a verification link");
    await service.completeOAuth({ token: tokenFrom(first.verificationUrl), discordUserId: returning });
    await submit(tokenFrom(first.verificationUrl), "rejoin-token");
    discord.memberRoles.get(returning)?.delete(VERIFIED_ROLE);

    const before = await db.query.verificationSessions.findMany({ where: eq(verificationSessions.discordId, returning) });
    const again = await service.handleMemberJoin(joinInput(returning));
    expect(again.outcome).toBe("restored");
    expect(discord.memberRoles.get(returning)?.has(VERIFIED_ROLE)).toBe(true);
    const after = await db.query.verificationSessions.findMany({ where: eq(verificationSessions.discordId, returning) });
    expect(after).toHaveLength(before.length);
  });
});
