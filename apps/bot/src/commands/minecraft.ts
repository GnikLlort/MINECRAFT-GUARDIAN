import { z } from "zod";
import type { MinecraftServerRow } from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import { NotFoundError } from "@guardian/shared";
import type { BotContext } from "../context.js";
import { relativeTime } from "./helpers.js";
import { integer, leaf, text, type CommandDefinition } from "./types.js";

const STATUS_COLORS: Record<MinecraftServerRow["status"], number> = {
  online: EMBED_COLORS.success,
  offline: EMBED_COLORS.danger,
  unknown: EMBED_COLORS.neutral,
};

/** Resolves a server by its exact name, ignoring case. */
async function findServer(ctx: BotContext, name: string): Promise<MinecraftServerRow> {
  const { items } = await ctx.monitor.listServers({ page: 1, pageSize: 100 });
  const wanted = name.trim().toLowerCase();
  const matches = items.filter((server) => server.name.toLowerCase() === wanted);
  if (matches.length === 0) throw new NotFoundError(`No server named "${name}"`);
  if (matches.length > 1) throw new NotFoundError(`More than one server is named "${name}"`);
  const server = matches[0];
  if (!server) throw new NotFoundError(`No server named "${name}"`);
  return server;
}

function serverEmbed(server: MinecraftServerRow, title: string): ReturnType<typeof buildEmbed> {
  const fields = [
    { name: "Address", value: `\`${server.address}:${server.port}\``, inline: true },
    { name: "Edition", value: `${server.edition} (${server.transport})`, inline: true },
    { name: "Status", value: server.status, inline: true },
  ];
  if (server.lastPlayersOnline !== null) {
    fields.push({ name: "Players", value: String(server.lastPlayersOnline), inline: true });
  }
  if (server.lastLatencyMs !== null) fields.push({ name: "Latency", value: `${server.lastLatencyMs} ms`, inline: true });
  if (server.lastCheckAt) fields.push({ name: "Last check", value: relativeTime(server.lastCheckAt), inline: true });
  return buildEmbed({
    title,
    description: server.name,
    color: STATUS_COLORS[server.status] ?? EMBED_COLORS.neutral,
    fields,
  });
}

const nameOption = text("name", "Server name", { minLength: 2, maxLength: 64 });

export const minecraftCommand: CommandDefinition = {
  name: "mc",
  description: "Minecraft servers: status, manual checks and management",
  subcommands: [
    leaf({
      name: "list",
      description: "List the monitored servers",
      permission: "minecraft.view",
      options: [],
      schema: z.object({}),
      execute: async (ctx, _input, io) => {
        const { items } = await ctx.monitor.listServers({ page: 1, pageSize: 25 });
        const description =
          items.length === 0
            ? "No servers are configured."
            : items
                .map(
                  (server) =>
                    `**${server.name}** - ${server.status}` +
                    `${server.lastPlayersOnline === null ? "" : ` - ${server.lastPlayersOnline} player(s)`}` +
                    `${server.enabled ? "" : " - disabled"}`,
                )
                .join("\n");
        await io.reply({
          embeds: [buildEmbed({ title: "Minecraft servers", description, color: EMBED_COLORS.info })],
        });
      },
    }),
    leaf({
      name: "status",
      description: "Show the last recorded status of a server",
      permission: "minecraft.view",
      options: [nameOption],
      schema: z.object({ name: z.string().min(2).max(64) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        await io.reply({ embeds: [serverEmbed(server, "Server status")] });
      },
    }),
    leaf({
      name: "check",
      description: "Check a server now",
      permission: "minecraft.view",
      options: [nameOption],
      schema: z.object({ name: z.string().min(2).max(64) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        const outcome = await ctx.monitor.checkServer(server.id);
        if (!outcome) throw new NotFoundError("That server is disabled or has been deleted");
        const embed = serverEmbed(outcome.server, "Check complete");
        embed.fields?.push({ name: "Transition", value: outcome.transition, inline: true });
        if (outcome.check.errorMessage) embed.fields?.push({ name: "Error", value: outcome.check.errorMessage.slice(0, 1024) });
        await io.reply({ embeds: [embed] });
      },
    }),
    leaf({
      name: "add",
      description: "Add a server to monitor",
      permission: "minecraft.manage",
      options: [
        nameOption,
        text("address", "Hostname or IP address, without a scheme", { minLength: 1, maxLength: 253 }),
        text("edition", "Server edition", {
          choices: [
            { name: "java", value: "java" },
            { name: "bedrock", value: "bedrock" },
          ],
        }),
        integer("port", "Port (default: 25565 for Java, 19132 for Bedrock)", { required: false, minValue: 1, maxValue: 65_535 }),
      ],
      schema: z.object({
        name: z.string().min(2).max(64),
        address: z.string().min(1).max(253),
        edition: z.enum(["java", "bedrock"]),
        port: z.number().int().min(1).max(65_535).optional(),
      }),
      execute: async (ctx, input, io) => {
        const server = await ctx.monitor.createServer(
          { name: input.name, address: input.address, edition: input.edition, port: input.port },
          io.actorId,
        );
        await io.reply({ embeds: [serverEmbed(server, "Server added")] });
      },
    }),
    leaf({
      name: "remove",
      description: "Stop monitoring a server",
      permission: "minecraft.manage",
      options: [nameOption],
      schema: z.object({ name: z.string().min(2).max(64) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        await ctx.monitor.deleteServer(server.id, io.actorId);
        await io.reply({
          embeds: [
            buildEmbed({
              title: "Server removed",
              description: server.name,
              color: EMBED_COLORS.neutral,
            }),
          ],
        });
      },
    }),
  ],
};
