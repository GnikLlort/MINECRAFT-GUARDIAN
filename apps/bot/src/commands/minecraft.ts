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
  if (server.lastLatencyMs !== null)
    fields.push({ name: "Latency", value: `${server.lastLatencyMs} ms`, inline: true });
  if (server.lastCheckAt)
    fields.push({ name: "Last check", value: relativeTime(server.lastCheckAt), inline: true });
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
      feature: "minecraft.monitoring",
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
      feature: "minecraft.monitoring",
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
      feature: "minecraft.monitoring",
      options: [nameOption],
      schema: z.object({ name: z.string().min(2).max(64) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        const outcome = await ctx.monitor.checkServer(server.id);
        if (!outcome) throw new NotFoundError("That server is disabled or has been deleted");
        const embed = serverEmbed(outcome.server, "Check complete");
        embed.fields?.push({ name: "Transition", value: outcome.transition, inline: true });
        if (outcome.check.errorMessage)
          embed.fields?.push({ name: "Error", value: outcome.check.errorMessage.slice(0, 1024) });
        await io.reply({ embeds: [embed] });
      },
    }),
    leaf({
      name: "history",
      description: "Show recent recorded checks for a server",
      permission: "minecraft.view",
      feature: "minecraft.monitoring",
      options: [
        nameOption,
        integer("days", "Look-back period", { required: false, minValue: 1, maxValue: 30 }),
      ],
      schema: z.object({ name: z.string().min(2).max(64), days: z.number().int().min(1).max(30).default(7) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        const from = new Date(Date.now() - input.days * 86_400_000);
        const { items, total } = await ctx.monitor.listChecks({
          serverId: server.id,
          from,
          page: 1,
          pageSize: 10,
        });
        const lines = items.map((check) => {
          const at = Math.floor(check.checkedAt.getTime() / 1000);
          return (
            `<t:${at}:R> — ${check.online ? "online" : "offline"}` +
            `${check.latencyMs === null ? "" : `, ${check.latencyMs} ms`}` +
            `${check.playersOnline === null ? "" : `, ${check.playersOnline} player(s)`}`
          );
        });
        await io.reply({
          embeds: [
            buildEmbed({
              title: `${server.name} check history`,
              description: lines.length
                ? lines.join("\\n")
                : `No checks recorded in the last ${input.days} day(s).`,
              color: EMBED_COLORS.info,
              fields: [
                { name: "Recorded checks", value: String(total), inline: true },
                { name: "Period", value: `${input.days} day(s)`, inline: true },
              ],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "incidents",
      description: "Show recent uptime incidents for a server",
      permission: "minecraft.view",
      feature: "minecraft.monitoring",
      options: [nameOption],
      schema: z.object({ name: z.string().min(2).max(64) }),
      execute: async (ctx, input, io) => {
        const server = await findServer(ctx, input.name);
        const { items, total } = await ctx.monitor.listIncidents({
          serverId: server.id,
          page: 1,
          pageSize: 8,
        });
        const description = items.length
          ? items
              .map((incident) => {
                const start = Math.floor(incident.startedAt.getTime() / 1000);
                const end = incident.resolvedAt
                  ? ` → <t:${Math.floor(incident.resolvedAt.getTime() / 1000)}:R>`
                  : " → ongoing";
                const reason = incident.failureReason ? ` — ${incident.failureReason.slice(0, 180)}` : "";
                return `<t:${start}:R>${end}${reason}`;
              })
              .join("\\n")
          : "No incidents have been recorded.";
        await io.reply({
          embeds: [
            buildEmbed({
              title: `${server.name} incidents`,
              description,
              color: EMBED_COLORS.info,
              fields: [{ name: "Incidents", value: String(total), inline: true }],
            }),
          ],
        });
      },
    }),
    leaf({
      name: "add",
      description: "Add a server to monitor",
      permission: "minecraft.manage",
      feature: "minecraft.monitoring",
      options: [
        nameOption,
        text("address", "Hostname or IP address, without a scheme", { minLength: 1, maxLength: 253 }),
        text("edition", "Server edition", {
          choices: [{ name: "java", value: "java" }],
        }),
        integer("port", "Port (default: 25565)", { required: false, minValue: 1, maxValue: 65_535 }),
      ],
      schema: z.object({
        name: z.string().min(2).max(64),
        address: z.string().min(1).max(253),
        edition: z.literal("java"),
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
      feature: "minecraft.monitoring",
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
