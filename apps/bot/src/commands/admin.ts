import { listTenantAuditLogs, requireTenantId } from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import { integer, leaf, type CommandDefinition } from "./types.js";
import { z } from "zod";

/** Tenant-local tools only; this is not a platform-owner command. */
export const adminCommand: CommandDefinition = {
  name: "admin",
  description: "Tenant-local administration; platform controls remain in the owner console",
  subcommands: [
    leaf({
      name: "members",
      description: "List administrators and staff for this Discord server",
      permission: "administrators.manage",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const tenantId = await requireTenantId(ctx.db);
        const members = await ctx.authz.listTenantMembers(tenantId);
        const description = members.length
          ? members
              .slice(0, 20)
              .map(
                (member) =>
                  `• <@${member.discordId}> — ${member.role.replaceAll("_", " ").toLowerCase()} (${member.revokedAt ? "revoked" : "active"})`,
              )
              .join("\n")
          : "No staff memberships are configured.";
        await io.reply({
          embeds: [
            buildEmbed({
              title: "This server's staff",
              description,
              color: EMBED_COLORS.info,
              footer:
                members.length > 20
                  ? `Showing 20 of ${members.length} memberships`
                  : `${members.length} membership(s)`,
            }),
          ],
        });
      },
    }),
    leaf({
      name: "audit",
      description: "Review this server's recent administrative audit entries",
      permission: "audit.view",
      options: [integer("page", "Page number", { required: false, minValue: 1, maxValue: 1000 })],
      schema: z.object({ page: z.number().int().min(1).max(1000).default(1) }),
      execute: async (ctx, input, io) => {
        const tenantId = await requireTenantId(ctx.db);
        const { items, total } = await listTenantAuditLogs(ctx.db, tenantId, {
          page: input.page,
          pageSize: 10,
        });
        const description = items.length
          ? items
              .map(
                (entry) =>
                  `• <t:${Math.floor(entry.createdAt.getTime() / 1000)}:R> — **${entry.action}** — <@${entry.actorId}> (${entry.result})`,
              )
              .join("\n")
          : "No administrative audit entries have been recorded.";
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Server audit log",
              description,
              color: EMBED_COLORS.info,
              footer: `Page ${input.page} of ${Math.max(1, Math.ceil(total / 10))} · ${total} total`,
            }),
          ],
        });
      },
    }),
  ],
};
