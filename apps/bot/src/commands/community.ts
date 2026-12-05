import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getTicketByChannel, listOpenTicketsForOwner, type TicketRow } from "@guardian/database";
import { EMBED_COLORS, buildEmbed, channelMention, userMention } from "@guardian/notifications";
import { NotFoundError, ValidationError } from "@guardian/shared";
import { xpForLevel } from "@guardian/community";
import type { BotContext } from "../context.js";
import { parseDuration, relativeTime, truncate } from "./helpers.js";
import {
  channel,
  integer,
  leaf,
  reasonSchema,
  snowflake,
  text,
  user,
  uuidSchema,
  type CommandDefinition,
} from "./types.js";

/**
 * The ticket channel is the access check: only the ticket owner and staff can
 * see it, so a command run inside it was typed by one of them.
 */
async function ticketInChannel(ctx: BotContext, channelId: string): Promise<TicketRow> {
  const ticket = await getTicketByChannel(ctx.db, channelId);
  if (!ticket) throw new NotFoundError("Run this command inside a ticket channel");
  return ticket;
}

export const ticketCommand: CommandDefinition = {
  name: "ticket",
  description: "Support tickets",
  subcommands: [
    leaf({
      name: "open",
      description: "Open a support ticket",
      permission: null,
      feature: "tickets.support",
      public: true,
      options: [
        text("type", "Type of ticket", {
          choices: [
            { name: "general", value: "general" },
            { name: "technical", value: "technical" },
            { name: "player report", value: "player_report" },
            { name: "ban appeal", value: "ban_appeal" },
            { name: "staff application", value: "staff_application" },
            { name: "admin support", value: "admin_support" },
          ],
        }),
        text("subject", "Short summary of the issue", { minLength: 3, maxLength: 100 }),
      ],
      schema: z.object({
        type: z.enum([
          "general",
          "technical",
          "player_report",
          "ban_appeal",
          "staff_application",
          "admin_support",
        ]),
        subject: z.string().trim().min(3).max(100),
      }),
      execute: async (ctx, input, io) => {
        const ticket = await ctx.tickets.open({
          ownerId: io.actorId,
          type: input.type,
          subject: input.subject,
          actorId: io.actorId,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Ticket #${ticket.number} opened`,
              description: ticket.subject,
              color: EMBED_COLORS.success,
              fields: [
                {
                  name: "Channel",
                  value: ticket.channelId ? channelMention(ticket.channelId) : "not created",
                },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "claim",
      description: "Claim the ticket in this channel",
      permission: "tickets.manage",
      feature: "tickets.support",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const ticket = await ticketInChannel(ctx, io.channelId);
        const claimed = await ctx.tickets.claim({ ticketId: ticket.id, staffId: io.actorId });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Ticket #${claimed.number} claimed`,
              description: `${userMention(io.actorId)} is now handling this ticket.`,
              color: EMBED_COLORS.info,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "close",
      description: "Close the ticket in this channel",
      permission: null,
      feature: "tickets.support",
      options: [
        text("reason", "Why the ticket is being closed", { required: false, minLength: 3, maxLength: 200 }),
      ],
      schema: z.object({ reason: reasonSchema.optional() }),
      execute: async (ctx, input, io) => {
        const ticket = await ticketInChannel(ctx, io.channelId);
        const closed = await ctx.tickets.close({
          ticketId: ticket.id,
          actorId: io.actorId,
          reason: input.reason ?? "Closed from Discord",
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Ticket #${closed.number} closed`,
              description: closed.closeReason ?? "No reason given",
              color: EMBED_COLORS.neutral,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "list",
      description: "List your open tickets",
      permission: null,
      feature: "tickets.support",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const tickets = await listOpenTicketsForOwner(ctx.db, io.actorId);
        const description =
          tickets.length === 0
            ? "You have no open tickets."
            : tickets
                .map(
                  (ticket) =>
                    `**#${ticket.number}** ${truncate(ticket.subject, 60)} - ${ticket.status}` +
                    `${ticket.channelId ? ` - ${channelMention(ticket.channelId)}` : ""}`,
                )
                .join("\n");
        await io.reply({
          embeds: [buildEmbed({ title: "Your open tickets", description, color: EMBED_COLORS.info })],
        });
      },
    }),
  ],
};

const MAX_GIVEAWAY_SECONDS = 30 * 24 * 3_600;

export const giveawayCommand: CommandDefinition = {
  name: "giveaway",
  description: "Giveaways",
  subcommands: [
    leaf({
      name: "start",
      description: "Start a giveaway",
      permission: "community.manage",
      feature: "community.advanced",
      options: [
        channel("channel", "Channel to post the giveaway in"),
        text("title", "Giveaway title", { minLength: 3, maxLength: 100 }),
        text("prize", "What can be won", { minLength: 1, maxLength: 200 }),
        integer("winners", "Number of winners", { minValue: 1, maxValue: 50 }),
        text("duration", "How long it runs, for example 2h or 1d", { minLength: 2, maxLength: 32 }),
      ],
      schema: z.object({
        channel: snowflake,
        title: z.string().trim().min(3).max(100),
        prize: z.string().trim().min(1).max(200),
        winners: z.number().int().min(1).max(50),
        duration: z.string().min(2).max(32),
      }),
      execute: async (ctx, input, io) => {
        const seconds = parseDuration(input.duration, MAX_GIVEAWAY_SECONDS);
        const giveaway = await ctx.giveaways.create({
          channelId: input.channel,
          title: input.title,
          prize: input.prize,
          winnerCount: input.winners,
          durationMinutes: Math.ceil(seconds / 60),
          createdBy: io.actorId,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Giveaway started",
              description: `**${giveaway.title}** in ${channelMention(giveaway.channelId)}`,
              color: EMBED_COLORS.success,
              fields: [
                { name: "Prize", value: giveaway.prize, inline: true },
                { name: "Winners", value: String(giveaway.winnerCount), inline: true },
                { name: "Ends", value: relativeTime(giveaway.endsAt), inline: true },
                { name: "Enter with", value: `\`/giveaway enter id:${giveaway.id}\`` },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "enter",
      description: "Enter a giveaway",
      permission: null,
      feature: "community.advanced",
      public: true,
      options: [text("id", "Giveaway ID", { minLength: 36, maxLength: 36 })],
      schema: z.object({ id: uuidSchema }),
      execute: async (ctx, input, io) => {
        const giveaway = await ctx.giveaways.enter(input.id, io.actorId);
        await io.reply({
          embeds: [
            buildEmbed({
              title: "You are entered",
              description: `**${giveaway.title}** - winners are drawn ${relativeTime(giveaway.endsAt)}.`,
              color: EMBED_COLORS.success,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "list",
      description: "List open giveaways",
      permission: null,
      feature: "community.advanced",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const { items } = await ctx.giveaways.list({ status: "active", page: 1, pageSize: 10 });
        const description =
          items.length === 0
            ? "No giveaways are running."
            : items
                .map(
                  (giveaway) =>
                    `**${giveaway.title}** - ${channelMention(giveaway.channelId)} - ends ${relativeTime(giveaway.endsAt)}\n` +
                    `\`${giveaway.id}\``,
                )
                .join("\n\n");
        await io.reply({
          embeds: [buildEmbed({ title: "Open giveaways", description, color: EMBED_COLORS.info })],
        });
      },
    }),
    leaf({
      name: "end",
      description: "End a giveaway now and draw winners",
      permission: "community.manage",
      feature: "community.advanced",
      options: [text("id", "Giveaway ID", { minLength: 36, maxLength: 36 })],
      schema: z.object({ id: uuidSchema }),
      execute: async (ctx, input, io) => {
        const { giveaway, winners } = await ctx.giveaways.end(input.id, io.actorId);
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Giveaway ended",
              description: `**${giveaway.title}**`,
              color: EMBED_COLORS.neutral,
              fields: [
                {
                  name: "Winners",
                  value: winners.length > 0 ? winners.map((id) => userMention(id)).join(", ") : "No entries.",
                },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "cancel",
      description: "Cancel a giveaway without drawing winners",
      permission: "community.manage",
      feature: "community.advanced",
      options: [text("id", "Giveaway ID", { minLength: 36, maxLength: 36 })],
      schema: z.object({ id: uuidSchema }),
      execute: async (ctx, input, io) => {
        const giveaway = await ctx.giveaways.cancel(input.id, io.actorId);
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Giveaway cancelled",
              description: `**${giveaway.title}**`,
              color: EMBED_COLORS.neutral,
            }),
          ],
        });
      },
    }),
  ],
};

const MAX_TRANSFER = 1_000_000_000_000;

export const economyCommand: CommandDefinition = {
  name: "economy",
  description: "Server currency: balance, rewards, transfers and the shop",
  subcommands: [
    leaf({
      name: "balance",
      description: "Show a balance",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [user("user", "Member (defaults to you)", false)],
      schema: z.object({ user: snowflake.optional() }),
      execute: async (ctx, input, io) => {
        const target = input.user ?? io.actorId;
        const account = await ctx.economy.balance(target);
        const config = await ctx.economy.getConfig();
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Balance of ${userMention(target)}`,
              description: `**${account.balance}** ${config.economy.currencyName}`,
              color: EMBED_COLORS.info,
              fields: [
                { name: "Lifetime earned", value: String(account.lifetimeEarned), inline: true },
                { name: "Lifetime spent", value: String(account.lifetimeSpent), inline: true },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "daily",
      description: "Claim the daily reward",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const config = await ctx.economy.getConfig();
        const { account, amount } = await ctx.economy.claim({ discordId: io.actorId, kind: "daily" });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Daily reward claimed",
              description: `You received **${amount}** ${config.economy.currencyName}. Balance: **${account.balance}**.`,
              color: EMBED_COLORS.success,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "weekly",
      description: "Claim the weekly reward",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const config = await ctx.economy.getConfig();
        const { account, amount } = await ctx.economy.claim({ discordId: io.actorId, kind: "weekly" });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Weekly reward claimed",
              description: `You received **${amount}** ${config.economy.currencyName}. Balance: **${account.balance}**.`,
              color: EMBED_COLORS.success,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "transfer",
      description: "Send currency to another member",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [
        user("user", "Member to pay"),
        integer("amount", "Amount to send", { minValue: 1, maxValue: MAX_TRANSFER }),
      ],
      schema: z.object({ user: snowflake, amount: z.number().int().min(1).max(MAX_TRANSFER) }),
      execute: async (ctx, input, io) => {
        if (input.user === io.actorId) throw new ValidationError("You cannot transfer to yourself");
        const config = await ctx.economy.getConfig();
        const result = await ctx.economy.transfer({
          fromId: io.actorId,
          toId: input.user,
          amount: input.amount,
          // One transfer per member, recipient and amount per second.
          idempotencyKey: `transfer:${io.actorId}:${input.user}:${input.amount}:${Math.floor(Date.now() / 1000)}`,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: result.duplicate ? "Transfer already processed" : "Transfer sent",
              description: `${userMention(io.actorId)} sent **${result.amount}** ${config.economy.currencyName} to ${userMention(input.user)}.`,
              color: EMBED_COLORS.success,
              fields: [{ name: "Fee", value: String(result.fee), inline: true }],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "shop",
      description: "List the items for sale",
      permission: null,
      feature: "community.basic",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const config = await ctx.economy.getConfig();
        const items = await ctx.economy.listShop(true);
        const description =
          items.length === 0
            ? "The shop is empty."
            : items
                .map(
                  (item) =>
                    `**${item.name}** - ${item.price} ${config.economy.currencyName}` +
                    `${item.stock === null ? "" : ` (${item.stock} left)`}\n` +
                    `${item.description ? `${truncate(item.description, 80)}\n` : ""}\`${item.id}\``,
                )
                .join("\n\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Shop",
              description,
              color: EMBED_COLORS.info,
              footer: "Buy with /economy buy",
            }),
          ],
        });
      },
    }),
    leaf({
      name: "buy",
      description: "Buy an item from the shop",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [text("id", "Item ID", { minLength: 36, maxLength: 36 })],
      schema: z.object({ id: uuidSchema }),
      execute: async (ctx, input, io) => {
        const config = await ctx.economy.getConfig();
        const { account, item } = await ctx.economy.purchase({
          discordId: io.actorId,
          itemId: input.id,
          idempotencyKey: `purchase:${io.actorId}:${input.id}:${randomUUID()}`,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Purchase complete",
              description: `You bought **${item.name}** for ${item.price} ${config.economy.currencyName}.`,
              color: EMBED_COLORS.success,
              fields: [{ name: "Balance", value: String(account.balance), inline: true }],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "adjust",
      description: "Credit or debit a member's balance",
      permission: "community.manage",
      feature: "community.basic",
      options: [
        user("user", "Member"),
        integer("amount", "Positive to credit, negative to debit", {
          minValue: -MAX_TRANSFER,
          maxValue: MAX_TRANSFER,
        }),
        text("reason", "Why the balance is being changed", { minLength: 3, maxLength: 200 }),
      ],
      schema: z.object({
        user: snowflake,
        amount: z.number().int().min(-MAX_TRANSFER).max(MAX_TRANSFER),
        reason: z.string().trim().min(3).max(200),
      }),
      execute: async (ctx, input, io) => {
        const config = await ctx.economy.getConfig();
        const account = await ctx.economy.adminAdjust({
          discordId: input.user,
          amount: input.amount,
          reason: input.reason,
          actorId: io.actorId,
          idempotencyKey: `adjust:${io.actorId}:${input.user}:${randomUUID()}`,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Balance adjusted",
              description: `${userMention(input.user)}: ${input.amount > 0 ? "+" : ""}${input.amount} ${config.economy.currencyName}`,
              color: EMBED_COLORS.info,
              fields: [
                { name: "New balance", value: String(account.balance), inline: true },
                { name: "Reason", value: truncate(input.reason, 1024) },
              ],
            }),
          ],
        });
      },
    }),
  ],
};

export const levelCommand: CommandDefinition = {
  name: "level",
  description: "Levelling: your rank and the leaderboard",
  subcommands: [
    leaf({
      name: "rank",
      description: "Show a member's level",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [user("user", "Member (defaults to you)", false)],
      schema: z.object({ user: snowflake.optional() }),
      execute: async (ctx, input, io) => {
        const target = input.user ?? io.actorId;
        const profile = await ctx.engagement.profile(target);
        if (!profile) {
          await io.reply({
            embeds: [
              buildEmbed({
                title: "No level yet",
                description: `${userMention(target)} has not earned any XP.`,
                color: EMBED_COLORS.neutral,
              }),
            ],
          });
          return;
        }
        const next = xpForLevel(profile.level + 1);
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Level ${profile.level}`,
              description: userMention(target),
              color: EMBED_COLORS.info,
              fields: [
                { name: "XP", value: `${profile.xp} / ${next}`, inline: true },
                { name: "Messages", value: String(profile.messageCount), inline: true },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "leaderboard",
      description: "Show the most active members",
      permission: null,
      feature: "community.basic",
      public: true,
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const profiles = await ctx.engagement.leaderboard(10);
        const description =
          profiles.length === 0
            ? "Nobody has earned XP yet."
            : profiles
                .map(
                  (profile, index) =>
                    `**${index + 1}.** ${userMention(profile.discordId)} - level ${profile.level} (${profile.xp} XP)`,
                )
                .join("\n");
        await io.reply({
          embeds: [buildEmbed({ title: "Leaderboard", description, color: EMBED_COLORS.info })],
        });
      },
    }),
  ],
};
