import { sql } from "drizzle-orm";
import {
  currentGuildId,
  addTicketEvent,
  addTicketMessage,
  createTicket,
  deleteTicket,
  getTicketByChannel,
  getTicketById,
  listOpenTicketsForOwner,
  listTicketMessages,
  listTickets,
  requireTenantId,
  updateTicket,
  writeAuditLog,
  type Database,
  type DbExecutor,
  type SettingsRepository,
  type TicketMessageRow,
  type TicketRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import {
  ConflictError,
  DISCORD_CHANNEL_TYPE,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  sanitizePlainText,
  type DiscordGateway,
  type Logger,
} from "@guardian/shared";
import { COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, type CommunityConfig } from "./config.js";

export interface TicketServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  logger: Logger;
  guildId: string;
  /** Resolves the destination of every ticket notification. */
  dispatcher: NotificationDispatcher;
}

const OWNER_OPEN = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AttachFiles"];
const OWNER_CLOSED = ["ViewChannel", "ReadMessageHistory"];
const STAFF_OPEN = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AttachFiles", "ManageMessages"];
const BOT_TICKET_ACCESS = ["ViewChannel", "SendMessages", "ReadMessageHistory", "AttachFiles"];

async function lockOpenTicketLimit(db: DbExecutor, ownerId: string): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('guardian.ticket_open_limit'), hashtext(${`${tenantId}:${ownerId}`}))`,
  );
}

/**
 * Support tickets backed by one Discord channel each.
 *
 * The channel permissions are the access control: only the owner and the
 * configured staff roles can view it. Closing never deletes the channel, so a
 * ticket can be reopened and the transcript remains available.
 */
export class TicketService {
  constructor(private readonly options: TicketServiceOptions) {}

  getConfig(): Promise<CommunityConfig> {
    return this.options.settings.get(COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, CommunityConfigSchema.parse(undefined));
  }

  async open(input: { ownerId: string; type: TicketRow["type"]; subject: string; actorId: string }): Promise<TicketRow> {
    const { db } = this.options;
    const config = await this.getConfig();
    if (!config.tickets.enabled) throw new ValidationError("Tickets are disabled");
    const subject = sanitizePlainText(input.subject, 100);
    if (subject.length < 3) throw new ValidationError("Subject must be at least 3 characters");

    const ticket = await db.transaction(async (tx) => {
      await lockOpenTicketLimit(tx, input.ownerId);
      const open = await listOpenTicketsForOwner(tx, input.ownerId);
      if (open.length >= config.tickets.maxOpenPerMember) {
        throw new ConflictError(`You already have ${open.length} open ticket(s)`);
      }
      return createTicket(tx, {
        guildId: currentGuildId() ?? this.options.guildId,
        type: input.type,
        ownerDiscordId: input.ownerId,
        subject,
        staffDiscordIds: config.tickets.staffRoleIds,
      });
    });
    const channelId = await this.createChannel(ticket, input.ownerId, config);

    const updated = (await updateTicket(db, ticket.id, { channelId })) ?? ticket;
    await addTicketEvent(db, { ticketId: ticket.id, actorDiscordId: input.actorId, eventType: "opened", metadata: { channelId } });
    await this.notify("tickets.new", `ticket-new:${ticket.id}`, updated, "New ticket", `${subject} (${ticket.type})`, input.ownerId, EMBED_COLORS.info);
    return updated;
  }

  /**
   * Sends one ticket notification and one support-activity log entry.
   * Staff-only content: the router refuses to deliver it to a channel every
   * member can read.
   */
  private async notify(
    category: string,
    dedupeKey: string,
    ticket: TicketRow,
    title: string,
    detail: string,
    actorId: string,
    color: number,
  ): Promise<void> {
    const config = await this.getConfig();
    await this.options.dispatcher
      .dispatch({
        category,
        dedupeKey,
        subject: `Ticket #${ticket.number}`,
        fallbackChannelId: config.tickets.transcriptChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${title} — ticket #${ticket.number}`,
              description: detail,
              color,
              fields: [
                { name: "Member", value: `<@${ticket.ownerDiscordId}>`, inline: true },
                { name: "By", value: `<@${actorId}>`, inline: true },
                ...(ticket.channelId ? [{ name: "Channel", value: `<#${ticket.channelId}>`, inline: true }] : []),
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.error({ err: error, ticketId: ticket.id, category }, "ticket notification failed"));
    await this.options.dispatcher
      .dispatch({
        category: "tickets.support_activity",
        dedupeKey: `${dedupeKey}:activity`,
        subject: `Ticket #${ticket.number}`,
        fallbackChannelId: config.tickets.transcriptChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `Ticket #${ticket.number}: ${title.toLowerCase()}`,
              description: detail,
              color: EMBED_COLORS.neutral,
              fields: [{ name: "By", value: `<@${actorId}>`, inline: true }],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.error({ err: error, ticketId: ticket.id }, "ticket activity log failed"));
  }

  private async createChannel(ticket: TicketRow, ownerId: string, config: CommunityConfig): Promise<string> {
    const { db, discord } = this.options;
    let createdChannelId: string | null = null;
    try {
      const bot = await discord.getBotUser();
      const channel = await discord.createChannel({
        name: `ticket-${ticket.number}`,
        type: DISCORD_CHANNEL_TYPE.GUILD_TEXT,
        parentId: config.tickets.categoryId,
        topic: `${ticket.type} ticket #${ticket.number} for ${ownerId}`.slice(0, 1024),
        reason: "Guardian ticket",
        // Hidden from everyone, visible to the bot, owner and configured staff roles.
        permissionOverwrites: [
          { id: currentGuildId() ?? this.options.guildId, type: "role", allow: [], deny: ["ViewChannel"] },
          { id: bot.id, type: "member", allow: BOT_TICKET_ACCESS, deny: [] },
          { id: ownerId, type: "member", allow: OWNER_OPEN, deny: [] },
          ...config.tickets.staffRoleIds.map((roleId) => ({ id: roleId, type: "role" as const, allow: STAFF_OPEN, deny: [] })),
        ],
      });
      createdChannelId = channel.id;
      await discord.sendChannelMessage(channel.id, {
        content: `<@${ownerId}> your ticket **#${ticket.number}** is open. Staff will reply here.`,
        allowedMentions: { users: [ownerId] },
      });
      return channel.id;
    } catch (error) {
      // Compensate both sides if Discord channel setup only partially succeeds.
      // Cleanup failures are logged without masking the original error.
      if (createdChannelId) {
        await discord.deleteChannel(createdChannelId, "Guardian ticket setup failed").catch((cleanupError: unknown) =>
          this.options.logger.error(
            { err: cleanupError, ticketId: ticket.id, channelId: createdChannelId },
            "failed to remove incomplete ticket channel",
          ),
        );
      }
      await deleteTicket(db, ticket.id).catch((cleanupError: unknown) =>
        this.options.logger.error({ err: cleanupError, ticketId: ticket.id }, "failed to remove incomplete ticket row"),
      );
      throw error;
    }
  }

  async claim(input: { ticketId: string; staffId: string }): Promise<TicketRow> {
    const ticket = await this.requireOpen(input.ticketId);
    if (ticket.ownerDiscordId === input.staffId) throw new ForbiddenError("You cannot claim your own ticket");
    const updated = await updateTicket(this.options.db, ticket.id, { status: "claimed", claimedBy: input.staffId });
    await addTicketEvent(this.options.db, { ticketId: ticket.id, actorDiscordId: input.staffId, eventType: "claimed" });
    if (!updated) throw new NotFoundError("Ticket not found");
    await this.notify("tickets.assignment", `ticket-claimed:${ticket.id}`, updated, "Ticket claimed", ticket.subject, input.staffId, EMBED_COLORS.info);
    return updated;
  }

  /** Marks an open ticket as escalated and notifies staff. */
  async escalate(input: { ticketId: string; actorId: string; reason: string }): Promise<TicketRow> {
    const ticket = await this.requireOpen(input.ticketId);
    const reason = sanitizePlainText(input.reason, 500);
    if (reason.length < 3) throw new ValidationError("Give a reason for the escalation");
    const updated = await updateTicket(this.options.db, ticket.id, {
      escalatedAt: new Date(),
      escalatedBy: input.actorId,
      escalationReason: reason,
    });
    await addTicketEvent(this.options.db, { ticketId: ticket.id, actorDiscordId: input.actorId, eventType: "escalated", metadata: { reason } });
    if (!updated) throw new NotFoundError("Ticket not found");
    await this.notify("tickets.escalation", `ticket-escalated:${ticket.id}`, updated, "Ticket escalated", reason, input.actorId, EMBED_COLORS.warning);
    return updated;
  }

  async close(input: { ticketId: string; actorId: string; reason: string }): Promise<TicketRow> {
    const { db, discord } = this.options;
    const ticket = await this.requireOpen(input.ticketId);
    const reason = sanitizePlainText(input.reason, 200) || "No reason given";
    const transcript = await this.buildTranscript(ticket);
    const updated = await updateTicket(db, ticket.id, {
      status: "closed",
      closedBy: input.actorId,
      closedAt: new Date(),
      closeReason: reason,
      transcript,
      transcriptGeneratedAt: new Date(),
    });
    // The owner can still read the transcript but can no longer write.
    if (ticket.channelId) {
      await discord.setChannelOverwrite(
        ticket.channelId,
        ticket.ownerDiscordId,
        "member",
        { allow: OWNER_CLOSED, deny: ["SendMessages"] },
        "Guardian ticket closed",
      );
    }
    await addTicketEvent(db, { ticketId: ticket.id, actorDiscordId: input.actorId, eventType: "closed", metadata: { reason } });
    if (!updated) throw new NotFoundError("Ticket not found");
    await this.notify("tickets.closure", `ticket-closed:${ticket.id}`, updated, "Ticket closed", reason, input.actorId, EMBED_COLORS.neutral);
    return updated;
  }

  async reopen(input: { ticketId: string; actorId: string }): Promise<TicketRow> {
    const { db, discord } = this.options;
    const config = await this.getConfig();
    const { ticket, updated } = await db.transaction(async (tx) => {
      const existing = await getTicketById(tx, input.ticketId);
      if (!existing) throw new NotFoundError("Ticket not found");
      await lockOpenTicketLimit(tx, existing.ownerDiscordId);
      const current = await getTicketById(tx, input.ticketId);
      if (!current) throw new NotFoundError("Ticket not found");
      if (current.status !== "closed") throw new ConflictError("Only closed tickets can be reopened");
      const open = await listOpenTicketsForOwner(tx, current.ownerDiscordId);
      if (open.length >= config.tickets.maxOpenPerMember) {
        throw new ConflictError(`You already have ${open.length} open ticket(s)`);
      }
      const reopened = await updateTicket(tx, current.id, {
        status: "open",
        reopenedAt: new Date(),
        closedBy: null,
        closedAt: null,
      });
      if (!reopened) throw new NotFoundError("Ticket not found");
      return { ticket: current, updated: reopened };
    });
    if (ticket.channelId) {
      await discord.setChannelOverwrite(
        ticket.channelId,
        ticket.ownerDiscordId,
        "member",
        { allow: OWNER_OPEN, deny: [] },
        "Guardian ticket reopened",
      );
    }
    await addTicketEvent(db, { ticketId: ticket.id, actorDiscordId: input.actorId, eventType: "reopened" });
    await this.notify(
      "tickets.support_activity",
      `ticket-reopened:${ticket.id}`,
      updated,
      "Ticket reopened",
      ticket.subject,
      input.actorId,
      EMBED_COLORS.info,
    );
    return updated;
  }

  /** Called by the bot for every message posted in a ticket channel. */
  async recordMessage(input: {
    channelId: string;
    discordMessageId: string;
    authorId: string;
    authorIsStaff: boolean;
    content: string;
    attachments?: { name: string; url: string }[];
  }): Promise<TicketMessageRow | null> {
    const ticket = await getTicketByChannel(this.options.db, input.channelId);
    if (!ticket || ticket.status === "closed" || ticket.status === "archived") return null;
    const message = await addTicketMessage(this.options.db, {
      ticketId: ticket.id,
      discordMessageId: input.discordMessageId,
      authorDiscordId: input.authorId,
      authorIsStaff: input.authorIsStaff,
      content: input.content.slice(0, 4000),
      attachments: input.attachments ?? [],
    });
    await updateTicket(this.options.db, ticket.id, { lastActivityAt: new Date() });
    return message;
  }

  async get(ticketId: string): Promise<{ ticket: TicketRow; messages: TicketMessageRow[] }> {
    const ticket = await getTicketById(this.options.db, ticketId);
    if (!ticket) throw new NotFoundError("Ticket not found");
    return { ticket, messages: await listTicketMessages(this.options.db, ticketId) };
  }

  list(filters: Parameters<typeof listTickets>[1]) {
    return listTickets(this.options.db, filters);
  }

  private async requireOpen(ticketId: string): Promise<TicketRow> {
    const ticket = await getTicketById(this.options.db, ticketId);
    if (!ticket) throw new NotFoundError("Ticket not found");
    if (ticket.status !== "open" && ticket.status !== "claimed") throw new ConflictError("Ticket is not open");
    return ticket;
  }

  private async buildTranscript(ticket: TicketRow): Promise<string> {
    const messages = await listTicketMessages(this.options.db, ticket.id);
    const header = `Ticket #${ticket.number} (${ticket.type})\nSubject: ${ticket.subject}\nOpened: ${ticket.createdAt.toISOString()}\n\n`;
    const body = messages
      .map((message) => {
        const entry = `[${message.createdAt.toISOString()}] ${message.authorIsStaff ? "STAFF" : "USER"} ${message.authorDiscordId}: ${message.content}`;
        const attachments = message.attachments.map((attachment) => `  Attachment: ${attachment.name} — ${attachment.url}`);
        return [entry, ...attachments].join("\n");
      })
      .join("\n");
    return `${header}${body}`.slice(0, 500_000);
  }

  /** Deletes the ticket channel and archives the record. Retention job only. */
  async archive(ticketId: string, actorId: string): Promise<void> {
    const { db, discord } = this.options;
    const ticket = await getTicketById(db, ticketId);
    if (!ticket) throw new NotFoundError("Ticket not found");
    if (ticket.channelId) await discord.deleteChannel(ticket.channelId, "Guardian ticket archived");
    await updateTicket(db, ticket.id, { status: "archived", channelId: null });
    await writeAuditLog(db, {
      actorId,
      actorType: "discord_user",
      action: "ticket.archived",
      targetType: "ticket",
      targetId: ticketId,
      result: "success",
      metadata: { number: ticket.number },
    });
  }
}
