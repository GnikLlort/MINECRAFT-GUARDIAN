import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  SettingsRepository,
  createTicket,
  ensureTenant,
  runWithTenant,
  ticketEvents,
  tickets,
  type Database,
} from "@guardian/database";
import { CommunityConfigSchema, TicketService } from "@guardian/community";
import {
  ConflictError,
  ExternalServiceError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  createLogger,
} from "@guardian/shared";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { FakeDiscordGateway } from "../helpers/fake-discord.js";
import { TEST_TENANT_ID, createTestDatabase, type TestDatabase } from "../helpers/postgres.js";

const OWNER = "100000000000000001";
const STAFF = "300000000000000003";
const MEMBER = "500000000000000005";
const OTHER = "500000000000000006";
const GUILD = "900000000000000001";
const STAFF_ROLE = "400000000000000004";
const CATEGORY = "910000000000000001";

const logger = createLogger({ service: "tickets-test", level: "fatal" });

let testDb: TestDatabase;
let db: Database;
let discord: FakeDiscordGateway;
let settings: SettingsRepository;
let service: TicketService;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.handle.db;
});

afterAll(async () => {
  await testDb.stop();
});

beforeEach(async () => {
  await testDb.reset();
  discord = new FakeDiscordGateway({
    id: GUILD,
    name: "Test Guild",
    ownerId: OWNER,
    memberCount: 5,
    iconUrl: null,
  });
  settings = new SettingsRepository(db, 0);
  await settings.set(
    "community.config",
    { tickets: { enabled: true, categoryId: CATEGORY, staffRoleIds: [STAFF_ROLE], maxOpenPerMember: 2 } },
    CommunityConfigSchema,
    OWNER,
  );
  service = new TicketService({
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
  });
});

describe("TicketService.open", () => {
  it("creates a private channel visible only to the owner and staff", async () => {
    const ticket = await service.open({
      ownerId: MEMBER,
      type: "general",
      subject: "  Cannot   connect \u0007",
      actorId: MEMBER,
    });
    expect(ticket.status).toBe("open");
    expect(ticket.subject).toBe("Cannot connect");
    expect(ticket.channelId).toBeTruthy();

    const overwrites = await discord.getChannelOverwrites(ticket.channelId ?? "");
    const everyone = overwrites.find((entry) => entry.id === GUILD);
    const owner = overwrites.find((entry) => entry.id === MEMBER);
    const staff = overwrites.find((entry) => entry.id === STAFF_ROLE);
    expect(everyone?.deny).toEqual(["ViewChannel"]);
    expect(owner?.type).toBe("member");
    expect(owner?.allow).toContain("SendMessages");
    expect(staff?.type).toBe("role");
    expect(staff?.allow).toContain("ManageMessages");
    const bot = overwrites.find((entry) => entry.id === "999999999999999999");
    expect(bot?.type).toBe("member");
    expect(bot?.allow).toContain("ViewChannel");
    expect(bot?.allow).toContain("SendMessages");

    const channel = await discord.getChannel(ticket.channelId ?? "");
    expect(channel?.parentId).toBe(CATEGORY);
    expect(discord.messages.at(-1)?.payload.allowedMentions?.users).toEqual([MEMBER]);

    const events = await db.select().from(ticketEvents).where(eq(ticketEvents.ticketId, ticket.id));
    expect(events.map((event) => event.eventType)).toEqual(["opened"]);
  });

  it("rejects short subjects and disabled tickets", async () => {
    await expect(
      service.open({ ownerId: MEMBER, type: "general", subject: "hi", actorId: MEMBER }),
    ).rejects.toBeInstanceOf(ValidationError);
    await settings.set("community.config", { tickets: { enabled: false } }, CommunityConfigSchema, OWNER);
    await expect(
      service.open({ ownerId: MEMBER, type: "general", subject: "Hello", actorId: MEMBER }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it("enforces the open ticket limit", async () => {
    await service.open({ ownerId: MEMBER, type: "general", subject: "First issue", actorId: MEMBER });
    await service.open({ ownerId: MEMBER, type: "technical", subject: "Second issue", actorId: MEMBER });
    await expect(
      service.open({ ownerId: MEMBER, type: "general", subject: "Third issue", actorId: MEMBER }),
    ).rejects.toBeInstanceOf(ConflictError);
    // A different member is unaffected.
    await expect(
      service.open({ ownerId: OTHER, type: "general", subject: "Other issue", actorId: OTHER }),
    ).resolves.toMatchObject({ status: "open" });
  });

  it("removes the ticket row when the channel cannot be created", async () => {
    discord.failures.set("createChannel", new ExternalServiceError("Discord down"));
    await expect(
      service.open({ ownerId: MEMBER, type: "general", subject: "Cannot connect", actorId: MEMBER }),
    ).rejects.toBeInstanceOf(ExternalServiceError);
    expect(await db.select().from(tickets)).toHaveLength(0);
  });

  it("deletes the channel and ticket if sending the opening message fails", async () => {
    discord.failures.set("sendChannelMessage", new ExternalServiceError("Discord send failed"));
    await expect(
      service.open({ ownerId: MEMBER, type: "general", subject: "Cannot connect", actorId: MEMBER }),
    ).rejects.toBeInstanceOf(ExternalServiceError);
    expect(discord.channels.size).toBe(0);
    expect(await db.select().from(tickets)).toHaveLength(0);
  });

  it("enforces the open-ticket limit across concurrent ticket opens", async () => {
    const results = await Promise.allSettled([
      service.open({ ownerId: MEMBER, type: "general", subject: "First issue", actorId: MEMBER }),
      service.open({ ownerId: MEMBER, type: "technical", subject: "Second issue", actorId: MEMBER }),
      service.open({ ownerId: MEMBER, type: "general", subject: "Third issue", actorId: MEMBER }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await db.select().from(tickets)).toHaveLength(2);
  });
});

describe("ticket lifecycle", () => {
  it("claims, records messages, closes with a transcript and reopens", async () => {
    const ticket = await service.open({
      ownerId: MEMBER,
      type: "ban_appeal",
      subject: "Appeal my ban",
      actorId: MEMBER,
    });
    const channelId = ticket.channelId ?? "";

    await expect(service.claim({ ticketId: ticket.id, staffId: MEMBER })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    const claimed = await service.claim({ ticketId: ticket.id, staffId: STAFF });
    expect(claimed.status).toBe("claimed");
    expect(claimed.claimedBy).toBe(STAFF);

    const first = await service.recordMessage({
      channelId,
      discordMessageId: "700000000000000001",
      authorId: MEMBER,
      authorIsStaff: false,
      content: "I was banned by mistake",
      attachments: [{ name: "proof.png", url: "https://cdn.example/proof.png" }],
    });
    expect(first?.attachments).toEqual([{ name: "proof.png", url: "https://cdn.example/proof.png" }]);
    await service.recordMessage({
      channelId,
      discordMessageId: "700000000000000002",
      authorId: STAFF,
      authorIsStaff: true,
      content: "Looking into it",
    });
    // A message outside a ticket channel is ignored.
    expect(
      await service.recordMessage({
        channelId: "910000000000000099",
        discordMessageId: "x",
        authorId: MEMBER,
        authorIsStaff: false,
        content: "hi",
      }),
    ).toBeNull();

    const closed = await service.close({ ticketId: ticket.id, actorId: STAFF, reason: "Resolved" });
    expect(closed.status).toBe("closed");
    expect(closed.closeReason).toBe("Resolved");
    expect(closed.transcript).toContain("USER 500000000000000005: I was banned by mistake");
    expect(closed.transcript).toContain("Attachment: proof.png — https://cdn.example/proof.png");
    expect(closed.transcript).toContain("STAFF 300000000000000003: Looking into it");

    const overwrites = await discord.getChannelOverwrites(channelId);
    const owner = overwrites.find((entry) => entry.id === MEMBER);
    expect(owner?.deny).toEqual(["SendMessages"]);
    expect(owner?.allow).toContain("ReadMessageHistory");

    // A closed ticket does not record further messages and cannot be closed again.
    expect(
      await service.recordMessage({
        channelId,
        discordMessageId: "700000000000000003",
        authorId: MEMBER,
        authorIsStaff: false,
        content: "hello?",
      }),
    ).toBeNull();
    await expect(
      service.close({ ticketId: ticket.id, actorId: STAFF, reason: "again" }),
    ).rejects.toBeInstanceOf(ConflictError);

    const reopened = await service.reopen({ ticketId: ticket.id, actorId: MEMBER });
    expect(reopened.status).toBe("open");
    const after = (await discord.getChannelOverwrites(channelId)).find((entry) => entry.id === MEMBER);
    expect(after?.deny).toEqual([]);
    expect(after?.allow).toContain("SendMessages");

    const { messages } = await service.get(ticket.id);
    expect(messages).toHaveLength(2);
  });

  it("enforces the open-ticket limit when reopening a closed ticket", async () => {
    const closed = await service.open({
      ownerId: MEMBER,
      type: "general",
      subject: "Closed issue",
      actorId: MEMBER,
    });
    await service.close({ ticketId: closed.id, actorId: STAFF, reason: "Resolved" });
    await service.open({ ownerId: MEMBER, type: "general", subject: "Current issue one", actorId: MEMBER });
    await service.open({ ownerId: MEMBER, type: "technical", subject: "Current issue two", actorId: MEMBER });

    await expect(service.reopen({ ticketId: closed.id, actorId: MEMBER })).rejects.toBeInstanceOf(
      ConflictError,
    );
    const [stillClosed] = await db.select().from(tickets).where(eq(tickets.id, closed.id));
    expect(stillClosed?.status).toBe("closed");
  });

  it("reports unknown tickets", async () => {
    await expect(service.get("00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service.claim({ ticketId: "00000000-0000-4000-8000-000000000000", staffId: STAFF }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it("archives the ticket and deletes its channel", async () => {
    const ticket = await service.open({
      ownerId: MEMBER,
      type: "general",
      subject: "Old issue",
      actorId: MEMBER,
    });
    const channelId = ticket.channelId ?? "";
    await service.close({ ticketId: ticket.id, actorId: STAFF, reason: "done" });
    await service.archive(ticket.id, OWNER);
    const row = (await db.select().from(tickets).where(eq(tickets.id, ticket.id)))[0];
    expect(row?.status).toBe("archived");
    expect(row?.channelId).toBeNull();
    expect(discord.channels.has(channelId)).toBe(false);
  });
});

describe("per-tenant ticket numbering", () => {
  it("starts at 1 for every tenant and never reuses a number", async () => {
    const open = (tenantId: string, guildId: string, subject: string) =>
      runWithTenant({ tenantId, guildId }, () =>
        createTicket(db, { guildId, type: "general", ownerDiscordId: MEMBER, subject }),
      );

    expect((await open(TEST_TENANT_ID, GUILD, "first")).number).toBe(1);
    expect((await open(TEST_TENANT_ID, GUILD, "second")).number).toBe(2);

    const other = await ensureTenant(db, {
      guildId: "900000000000000002",
      name: "Second guild",
      guildOwnerDiscordId: OWNER,
    });
    expect((await open(other.tenant.id, other.tenant.guildId, "elsewhere")).number).toBe(1);

    // The first tenant continues its own sequence.
    expect((await open(TEST_TENANT_ID, GUILD, "third")).number).toBe(3);
  });
});
