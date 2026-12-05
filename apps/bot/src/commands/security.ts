import { z } from "zod";
import { listQuarantineRecords, listRaidIncidents } from "@guardian/database";
import { EMBED_COLORS, buildEmbed, userMention } from "@guardian/notifications";
import { ForbiddenError, NotFoundError } from "@guardian/shared";
import { relativeTime, truncate } from "./helpers.js";
import { integer, leaf, reasonSchema, snowflake, text, user, type CommandDefinition } from "./types.js";

export const securityCommand: CommandDefinition = {
  name: "security",
  description: "Security: lockdown, anti-raid status, quarantine and verification review",
  subcommands: [
    leaf({
      name: "lockdown",
      description: "Activate or release the server lockdown (owner only)",
      permission: "security.lockdown",
      feature: "security.anti_raid",
      options: [
        text("action", "What to do", {
          choices: [
            { name: "on", value: "on" },
            { name: "off", value: "off" },
          ],
        }),
        text("reason", "Why the lockdown is being changed", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ action: z.enum(["on", "off"]), reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        // Lockdown rewrites channel permissions, so it is reserved for the
        // owner of this server even when a staff role holds security.lockdown.
        // The platform owner has no standing here unless this server's
        // membership makes them its owner.
        if (!(await ctx.authz.isTenantOwner(io.actorId))) {
          throw new ForbiddenError("Only the owner of this server can change the lockdown");
        }
        if (input.action === "on") {
          const verification = await ctx.security.get("verification");
          const activation = await ctx.lockdown.activate({
            guildId: ctx.guildId,
            reason: input.reason,
            actorId: io.actorId,
            config: ctx.config.lockdown,
            unverifiedRoleId: verification.newMemberRoleId,
          });
          await io.reply({
            embeds: [
              buildEmbed({
                title: activation.alreadyActive ? "Lockdown is already active" : "Lockdown activated",
                description: truncate(input.reason, 4096),
                color: EMBED_COLORS.critical,
                fields: [
                  { name: "Overwrites applied", value: String(activation.applied), inline: true },
                  { name: "Failed", value: String(activation.failed), inline: true },
                ],
              }),
            ],
          });
          return;
        }
        const release = await ctx.lockdown.release({
          guildId: ctx.guildId,
          actorId: io.actorId,
          reason: input.reason,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: release.released ? "Lockdown released" : "No lockdown is active",
              description: truncate(input.reason, 4096),
              color: release.released ? EMBED_COLORS.success : EMBED_COLORS.neutral,
              fields: [
                { name: "Overwrites restored", value: String(release.restored), inline: true },
                { name: "Failed", value: String(release.failed), inline: true },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "raid",
      description: "Show anti-raid thresholds and recent incidents",
      permission: "raid.view",
      feature: "security.anti_raid",
      options: [integer("page", "Page number", { required: false, minValue: 1, maxValue: 1000 })],
      schema: z.object({ page: z.number().int().min(1).max(1000).optional() }),
      execute: async (ctx, input, io) => {
        const page = input.page ?? 1;
        const config = ctx.config.raid;
        const { items, total } = await listRaidIncidents(ctx.db, { page, pageSize: 5 });
        const thresholds = [
          `Joins: warning at ${config.joinWarningCount}/${config.joinWarningWindowSeconds}s, lockdown at ${config.joinLockdownCount}/${config.joinLockdownWindowSeconds}s`,
          `Leaves: warning at ${config.leaveWarningCount}/${config.leaveWarningWindowSeconds}s`,
          `Bans and kicks: warning at ${config.banKickWarningCount}/${config.banKickWindowSeconds}s`,
          `Automatic lockdown: ${config.autoLockdown ? "on" : "off"}`,
          `Alert channel: ${config.alertChannelId ? `<#${config.alertChannelId}>` : "not set"}`,
        ].join("\n");
        const incidents =
          items.length === 0
            ? "No incidents recorded."
            : items
                .map(
                  (incident) =>
                    `**${incident.type}** (${incident.severity}, ${incident.status}) - ${relativeTime(incident.startedAt)}`,
                )
                .join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: config.enabled ? "Anti-raid is enabled" : "Anti-raid is disabled",
              description: thresholds,
              color: config.enabled ? EMBED_COLORS.info : EMBED_COLORS.neutral,
              fields: [{ name: "Recent incidents", value: incidents }],
              footer: `Page ${page} of ${Math.max(1, Math.ceil(total / 5))} (${total} total)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "quarantine",
      description: "List members currently in quarantine",
      permission: "security.quarantine",
      feature: "security.anti_raid",
      options: [integer("page", "Page number", { required: false, minValue: 1, maxValue: 1000 })],
      schema: z.object({ page: z.number().int().min(1).max(1000).optional() }),
      execute: async (ctx, input, io) => {
        const page = input.page ?? 1;
        const { items, total } = await listQuarantineRecords(ctx.db, {
          status: "active",
          page,
          pageSize: 10,
        });
        const description =
          items.length === 0
            ? "Nobody is quarantined."
            : items
                .map(
                  (record) =>
                    `${userMention(record.discordId)} - ${truncate(record.reason, 60)}` +
                    `${record.expiresAt ? ` - expires ${relativeTime(record.expiresAt)}` : " - until released"}`,
                )
                .join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Quarantined members",
              description,
              color: EMBED_COLORS.warning,
              footer: `Page ${page} of ${Math.max(1, Math.ceil(total / 10))} (${total} total)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "release",
      description: "Release a member from quarantine",
      permission: "security.quarantine",
      feature: "security.anti_raid",
      options: [
        user("user", "Member to release"),
        text("reason", "Why the member is being released", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({ user: snowflake, reason: reasonSchema }),
      execute: async (ctx, input, io) => {
        const released = await ctx.verification.releaseQuarantine({
          discordId: input.user,
          actorId: io.actorId,
          reason: input.reason,
        });
        if (!released) throw new NotFoundError("That member is not in quarantine");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Quarantine released",
              description: `${userMention(input.user)} - ${truncate(input.reason, 1024)}`,
              color: EMBED_COLORS.success,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "review",
      description: "Approve, deny or quarantine a member held for verification review",
      permission: "verification.manage",
      feature: "security.verification",
      options: [
        user("user", "Member to review"),
        text("decision", "Decision", {
          choices: [
            { name: "approve", value: "approve" },
            { name: "deny", value: "deny" },
            { name: "quarantine", value: "quarantine" },
          ],
        }),
        text("reason", "Reason recorded with the decision", { minLength: 3, maxLength: 500 }),
      ],
      schema: z.object({
        user: snowflake,
        decision: z.enum(["approve", "deny", "quarantine"]),
        reason: reasonSchema,
      }),
      execute: async (ctx, input, io) => {
        const record = await ctx.verification.review({
          discordId: input.user,
          actorId: io.actorId,
          decision: input.decision,
          reason: input.reason,
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `Verification ${input.decision}`,
              description: `${userMention(input.user)} - ${truncate(input.reason, 1024)}`,
              color: input.decision === "approve" ? EMBED_COLORS.success : EMBED_COLORS.warning,
              fields: [{ name: "Status", value: record.status, inline: true }],
            }),
          ],
        });
      },
    }),
  ],
};
