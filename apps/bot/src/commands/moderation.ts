import { z } from "zod";
import type { ModerationCaseRow } from "@guardian/database";
import { EMBED_COLORS, buildEmbed, userMention } from "@guardian/notifications";
import { formatDuration, parseDuration, relativeTime, truncate } from "./helpers.js";
import {
  integer,
  leaf,
  reasonSchema,
  snowflake,
  text,
  user,
  uuidSchema,
  type CommandDefinition,
} from "./types.js";

const ACTION_COLORS: Partial<Record<ModerationCaseRow["action"], number>> = {
  warn: EMBED_COLORS.warning,
  timeout: EMBED_COLORS.warning,
  kick: EMBED_COLORS.danger,
  ban: EMBED_COLORS.critical,
  unban: EMBED_COLORS.success,
  note: EMBED_COLORS.neutral,
  purge: EMBED_COLORS.neutral,
  slowmode: EMBED_COLORS.neutral,
};

export function caseEmbed(row: ModerationCaseRow, title = "Moderation case"): ReturnType<typeof buildEmbed> {
  const fields = [
    { name: "Member", value: userMention(row.targetDiscordId), inline: true },
    { name: "Moderator", value: userMention(row.moderatorDiscordId), inline: true },
    { name: "Action", value: row.action, inline: true },
    { name: "Reason", value: truncate(row.reason, 1024) },
  ];
  if (row.durationSeconds)
    fields.push({ name: "Duration", value: formatDuration(row.durationSeconds), inline: true });
  if (row.expiresAt) fields.push({ name: "Expires", value: relativeTime(row.expiresAt), inline: true });
  if (row.appealStatus !== "none") fields.push({ name: "Appeal", value: row.appealStatus, inline: true });
  return buildEmbed({
    title: `${title} #${row.caseNumber}`,
    color: ACTION_COLORS[row.action] ?? EMBED_COLORS.info,
    fields,
    timestamp: row.createdAt,
  });
}

const targetAndReason = z.object({ user: snowflake, reason: reasonSchema });

export const moderationCommand: CommandDefinition = {
  name: "mod",
  description: "Moderation: warnings, timeouts, kicks, bans, cases and appeals",
  subcommands: [
    leaf({
      name: "warn",
      description: "Warn a member",
      permission: "moderation.warn",
      feature: "moderation.basic",
      options: [
        user("user", "Member to warn"),
        text("reason", "Why the member is being warned", { minLength: 3, maxLength: 500 }),
        text("severity", "Severity of the warning", {
          required: false,
          choices: [
            { name: "minor", value: "minor" },
            { name: "moderate", value: "moderate" },
            { name: "severe", value: "severe" },
          ],
        }),
        integer("points", "Warning points (default depends on severity)", {
          required: false,
          minValue: 1,
          maxValue: 10,
        }),
      ],
      schema: targetAndReason.extend({
        severity: z.enum(["minor", "moderate", "severe"]).optional(),
        points: z.number().int().min(1).max(10).optional(),
      }),
      execute: async (ctx, input, io) => {
        const result = await ctx.moderation.warn({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
          severity: input.severity,
          points: input.points,
        });
        const embed = caseEmbed(result.moderationCase, "Warning");
        embed.fields?.push({ name: "Active points", value: String(result.activePoints), inline: true });
        await io.reply({ embeds: [embed] });
      },
    }),
    leaf({
      name: "timeout",
      description: "Time a member out",
      permission: "moderation.timeout",
      feature: "moderation.basic",
      options: [
        user("user", "Member to time out"),
        text("duration", "How long, for example 10m, 2h or 1d12h", { minLength: 2, maxLength: 32 }),
        text("reason", "Why the member is being timed out", { minLength: 3, maxLength: 500 }),
      ],
      schema: targetAndReason.extend({ duration: z.string().min(2).max(32) }),
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.timeout({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
          durationSeconds: parseDuration(input.duration),
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Timeout")] });
      },
    }),
    leaf({
      name: "untimeout",
      description: "Lift a member's timeout",
      permission: "moderation.timeout",
      feature: "moderation.basic",
      options: [
        user("user", "Member to release"),
        text("reason", "Why the timeout is being lifted", { minLength: 3, maxLength: 500 }),
      ],
      schema: targetAndReason,
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.untimeout({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Timeout lifted")] });
      },
    }),
    leaf({
      name: "kick",
      description: "Kick a member from the server",
      permission: "moderation.kick",
      feature: "moderation.basic",
      options: [
        user("user", "Member to kick"),
        text("reason", "Why the member is being kicked", { minLength: 3, maxLength: 500 }),
      ],
      schema: targetAndReason,
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.kick({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Kick")] });
      },
    }),
    leaf({
      name: "ban",
      description: "Ban a member from the server",
      permission: "moderation.ban",
      feature: "moderation.basic",
      options: [
        user("user", "Member to ban"),
        text("reason", "Why the member is being banned", { minLength: 3, maxLength: 500 }),
        integer("delete-messages", "Seconds of the member's messages to delete (0-604800)", {
          required: false,
          minValue: 0,
          maxValue: 604_800,
        }),
      ],
      schema: targetAndReason.extend({ "delete-messages": z.number().int().min(0).max(604_800).optional() }),
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.ban({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
          deleteMessageSeconds: input["delete-messages"],
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Ban")] });
      },
    }),
    leaf({
      name: "unban",
      description: "Lift a ban",
      permission: "moderation.ban",
      feature: "moderation.basic",
      options: [
        user("user", "Member to unban"),
        text("reason", "Why the ban is being lifted", { minLength: 3, maxLength: 500 }),
      ],
      schema: targetAndReason,
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.unban({
          targetId: input.user,
          moderatorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Unban")] });
      },
    }),
    leaf({
      name: "purge",
      description: "Bulk-delete recent messages in this channel",
      permission: "moderation.manage_cases",
      feature: "moderation.advanced",
      options: [
        integer("count", "How many messages to delete (1-100)", { minValue: 1, maxValue: 100 }),
        user("user", "Only delete messages from this member", false),
        text("reason", "Why the messages are being deleted", {
          required: false,
          minLength: 3,
          maxLength: 500,
        }),
      ],
      schema: z.object({
        count: z.number().int().min(1).max(100),
        user: snowflake.optional(),
        reason: reasonSchema.optional(),
      }),
      execute: async (ctx, input, io) => {
        const result = await ctx.moderation.purge({
          channelId: io.channelId,
          moderatorId: io.actorId,
          count: input.count,
          reason: input.reason ?? "Bulk message deletion",
          targetId: input.user,
        });
        const embed = caseEmbed(result.moderationCase, "Purge");
        embed.fields?.push({ name: "Deleted", value: `${result.deleted} message(s)`, inline: true });
        await io.reply({ embeds: [embed] });
      },
    }),
    leaf({
      name: "slowmode",
      description: "Set this channel's slowmode",
      permission: "channels.manage",
      options: [
        integer("seconds", "Slowmode in seconds (0 turns it off)", { minValue: 0, maxValue: 21_600 }),
        text("reason", "Why slowmode is being changed", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ seconds: z.number().int().min(0).max(21_600), reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.slowmode({
          channelId: io.channelId,
          moderatorId: io.actorId,
          seconds: input.seconds,
          reason: input.reason,
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, "Slowmode")] });
      },
    }),
    leaf({
      name: "case",
      description: "Show one moderation case",
      permission: "moderation.view",
      feature: "moderation.basic",
      options: [integer("number", "Case number", { minValue: 1 })],
      schema: z.object({ number: z.number().int().min(1) }),
      execute: async (ctx, input, io) => {
        const { moderationCase } = await ctx.moderation.getCaseByNumber(input.number);
        await io.reply({ embeds: [caseEmbed(moderationCase)] });
      },
    }),
    leaf({
      name: "cases",
      description: "List a member's moderation cases",
      permission: "moderation.view",
      feature: "moderation.basic",
      options: [
        user("user", "Member"),
        integer("page", "Page number", { required: false, minValue: 1, maxValue: 1000 }),
      ],
      schema: z.object({ user: snowflake, page: z.number().int().min(1).max(1000).optional() }),
      execute: async (ctx, input, io) => {
        const page = input.page ?? 1;
        const { items, total } = await ctx.moderation.listCases({
          targetDiscordId: input.user,
          page,
          pageSize: 10,
        });
        const description =
          items.length === 0
            ? "No cases."
            : items
                .map(
                  (row) =>
                    `**#${row.caseNumber}** ${row.action} - ${truncate(row.reason, 60)} (${relativeTime(row.createdAt)})`,
                )
                .join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Cases for ${userMention(input.user)}`,
              description,
              color: EMBED_COLORS.info,
              footer: `Page ${page} of ${Math.max(1, Math.ceil(total / 10))} (${total} total)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "case-reason",
      description: "Correct the reason of a case",
      permission: "moderation.manage_cases",
      feature: "moderation.advanced",
      options: [
        integer("number", "Case number", { minValue: 1 }),
        text("reason", "The corrected reason", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ number: z.number().int().min(1), reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        const { moderationCase } = await ctx.moderation.getCaseByNumber(input.number);
        const updated = await ctx.moderation.editCaseReason({
          caseId: moderationCase.id,
          actorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({ embeds: [caseEmbed(updated, "Case updated")] });
      },
    }),
    leaf({
      name: "case-delete",
      description: "Soft-delete a case",
      permission: "moderation.manage_cases",
      feature: "moderation.advanced",
      options: [
        integer("number", "Case number", { minValue: 1 }),
        text("reason", "Why the case is being deleted", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ number: z.number().int().min(1), reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        const { moderationCase } = await ctx.moderation.getCaseByNumber(input.number);
        await ctx.moderation.deleteCase({
          caseId: moderationCase.id,
          actorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Case #${moderationCase.caseNumber} deleted`,
              description: truncate(input.reason, 4096),
              color: EMBED_COLORS.neutral,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "warnings",
      description: "List a member's warnings",
      permission: "moderation.view",
      feature: "moderation.basic",
      options: [user("user", "Member")],
      schema: z.object({ user: snowflake }),
      execute: async (ctx, input, io) => {
        // The service returns the warnings that still count toward a
        // punishment; removed and expired ones are not listed.
        const warnings = await ctx.moderation.listWarnings(input.user);
        const description =
          warnings.length === 0
            ? "No active warnings."
            : warnings
                .slice(0, 15)
                .map(
                  (warning) =>
                    `${warning.severity} (${warning.points} pt) - ${truncate(warning.reason, 60)}` +
                    ` - ${userMention(warning.moderatorDiscordId)}`,
                )
                .join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Active warnings for ${userMention(input.user)}`,
              description,
              color: EMBED_COLORS.warning,
              footer: `${warnings.reduce((sum, warning) => sum + warning.points, 0)} active point(s)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "warning-remove",
      description: "Remove an active warning",
      permission: "moderation.manage_cases",
      feature: "moderation.advanced",
      options: [
        text("id", "Warning ID", { minLength: 36, maxLength: 36 }),
        text("reason", "Why the warning is being removed", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ id: uuidSchema, reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        const warning = await ctx.moderation.removeWarning({
          warningId: input.id,
          actorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Warning removed",
              description: `${userMention(warning.targetDiscordId)} - ${truncate(warning.reason, 1024)}`,
              color: EMBED_COLORS.success,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "appeals",
      description: "List pending appeals",
      permission: "moderation.manage_appeals",
      feature: "moderation.advanced",
      options: [integer("page", "Page number", { required: false, minValue: 1, maxValue: 1000 })],
      schema: z.object({ page: z.number().int().min(1).max(1000).optional() }),
      execute: async (ctx, input, io) => {
        const page = input.page ?? 1;
        const { items, total } = await ctx.moderation.listAppeals({ status: "pending", page, pageSize: 10 });
        const description =
          items.length === 0
            ? "No pending appeals."
            : items
                .map(
                  (appeal) =>
                    `\`${appeal.id}\`\n${userMention(appeal.targetDiscordId)} - ${truncate(appeal.reason, 80)} (${relativeTime(appeal.createdAt)})`,
                )
                .join("\n\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Pending appeals",
              description,
              color: EMBED_COLORS.info,
              footer: `Page ${page} of ${Math.max(1, Math.ceil(total / 10))} (${total} total)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "appeal-review",
      description: "Approve or deny an appeal",
      permission: "moderation.manage_appeals",
      feature: "moderation.advanced",
      options: [
        text("id", "Appeal ID", { minLength: 36, maxLength: 36 }),
        text("decision", "Decision", {
          choices: [
            { name: "approved", value: "approved" },
            { name: "denied", value: "denied" },
          ],
        }),
        text("notes", "Notes recorded with the decision", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ id: uuidSchema, decision: z.enum(["approved", "denied"]), notes: reasonSchema }),
      execute: async (ctx, input, io) => {
        const moderationCase = await ctx.moderation.reviewAppeal({
          appealId: input.id,
          reviewerId: io.actorId,
          decision: input.decision,
          notes: input.notes,
        });
        await io.reply({ embeds: [caseEmbed(moderationCase, `Appeal ${input.decision}`)] });
      },
    }),
  ],
};

/** Full-name alias for the historical /mod command. */
export const moderationAliasCommand: CommandDefinition = { ...moderationCommand, name: "moderation" };
