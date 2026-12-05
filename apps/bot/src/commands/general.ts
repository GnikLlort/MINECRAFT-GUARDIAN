import { z } from "zod";
import { requireTenantId, systemHealth } from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import { PERMISSION_LABELS } from "@guardian/permissions";
import { relativeTime } from "./helpers.js";
import { leaf, type CommandDefinition } from "./types.js";

const STATUS_COLORS: Record<string, number> = {
  healthy: EMBED_COLORS.success,
  degraded: EMBED_COLORS.warning,
  down: EMBED_COLORS.danger,
};

export const helpCommand: CommandDefinition = {
  name: "help",
  description: "List the commands you can use",
  subcommands: [
    leaf({
      name: null,
      description: "List the commands you can use",
      permission: null,
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        // Imported lazily so the registry and this module do not form a cycle.
        const { COMMAND_DEFINITIONS } = await import("./index.js");
        const tenantId = await requireTenantId(ctx.db);
        const entitlements = await ctx.entitlements.resolve(tenantId);
        const lines: string[] = [];
        for (const definition of COMMAND_DEFINITIONS) {
          const usable: string[] = [];
          for (const sub of definition.subcommands) {
            const authorized =
              sub.permission === null || (await ctx.authz.authorize(io.actorId, sub.permission));
            const entitled = !sub.feature || entitlements.entitlements[sub.feature].enabled;
            if (authorized && entitled) {
              usable.push(sub.name === null ? "" : `\`${sub.name}\``);
            }
          }
          if (usable.length === 0) continue;
          lines.push(`**/${definition.name}** ${usable.filter(Boolean).join(" ")}`.trim());
        }
        const permissions = await ctx.authz.getEffectivePermissions(io.actorId);
        const description = [
          lines.join("\n"),
          "",
          permissions.length > 0
            ? `Your permissions: ${permissions.map((permission) => PERMISSION_LABELS[permission]).join(", ")}`
            : "You do not hold any staff permissions. The dashboard is where roles are assigned.",
        ].join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Minecraft Guardian",
              description: description.slice(0, 4096),
              color: EMBED_COLORS.info,
            }),
          ],
        });
      },
    }),
  ],
};

export const statusCommand: CommandDefinition = {
  name: "status",
  description: "Show the health of the bot, the worker and the database",
  subcommands: [
    leaf({
      name: null,
      description: "Show the health of the bot, the worker and the database",
      permission: "system.view",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const rows = await ctx.db.select().from(systemHealth);
        const description =
          rows.length === 0
            ? "No component has reported its health yet."
            : rows
                .map(
                  (row) =>
                    `**${row.component}**: ${row.status}` +
                    `${row.message ? ` - ${row.message}` : ""} - heartbeat ${relativeTime(row.lastHeartbeatAt)}`,
                )
                .join("\n");
        const worst = rows.some((row) => row.status === "down")
          ? "down"
          : rows.some((row) => row.status === "degraded")
            ? "degraded"
            : "healthy";
        await io.reply({
          embeds: [
            buildEmbed({
              title: "System status",
              description,
              color: STATUS_COLORS[worst] ?? EMBED_COLORS.neutral,
            }),
          ],
        });
      },
    }),
  ],
};
