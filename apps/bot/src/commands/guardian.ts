import { requireTenantId } from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import { FEATURES } from "@guardian/permissions";
import { z } from "zod";
import { leaf, type CommandDefinition } from "./types.js";

/** Tenant-scoped overview; deliberately omits platform-owner controls and IDs. */
export const guardianCommand: CommandDefinition = {
  name: "guardian",
  description: "Show this server's Minecraft Guardian plan and enabled features",
  subcommands: [
    leaf({
      name: null,
      description: "Show this server's Minecraft Guardian plan and enabled features",
      permission: null,
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const tenantId = await requireTenantId(ctx.db);
        const resolved = await ctx.entitlements.resolve(tenantId);
        const enabled = Object.values(resolved.entitlements)
          .filter((item) => item.enabled)
          .map(
            (item) =>
              `• ${FEATURES[item.feature].label}${item.limitValue === null ? "" : ` (limit: ${item.limitValue})`}`,
          );
        const status = resolved.tenantStatus.replaceAll("_", " ");
        const description = [
          `**Plan:** ${resolved.plan?.name ?? "No plan assigned"}`,
          `**Server status:** ${status}`,
          "",
          "**Enabled capabilities**",
          enabled.length ? enabled.join("\n") : "No capabilities are currently enabled.",
          "",
          "For plan changes or feature access, contact the platform owner.",
        ].join("\n");
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Minecraft Guardian",
              description: description.slice(0, 4000),
              color: EMBED_COLORS.info,
            }),
          ],
        });
      },
    }),
  ],
};
