import {
  AuditLogEvent,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
  type APIEmbed,
  type ChatInputCommandInteraction,
  type CommandInteractionOptionResolver,
} from "discord.js";
import {
  COMMAND_DEFINITIONS,
  isPlainCommand,
  resolveLeaf,
  type CommandDefinition,
  type CommandOption,
  type OptionValues,
  type ReplyPayload,
} from "./commands/index.js";
import type { BotContext } from "./context.js";
import { toDiscordPayloads } from "./definitions.js";
import type { EventHandlers } from "./events.js";
import type { CommandInvocation, CommandRouter } from "./router.js";

/** How long after a kick the audit-log entry is still accepted as evidence. */
const KICK_EVIDENCE_MS = 15_000;

export function createClient(options: { enableMessageContentIntent: boolean }): Client {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildModeration,
  ];
  if (options.enableMessageContentIntent) intents.push(GatewayIntentBits.MessageContent);
  return new Client({ intents, partials: [Partials.GuildMember] });
}

/** Reads the declared options from an interaction. Missing options are null. */
export function readOptionValues(
  options: Pick<CommandInteractionOptionResolver, "getString" | "getInteger" | "getNumber" | "getBoolean" | "getUser" | "getChannel" | "getRole">,
  declared: CommandOption[],
): OptionValues {
  const values: OptionValues = {};
  for (const option of declared) {
    switch (option.type) {
      case "string":
        values[option.name] = options.getString(option.name);
        break;
      case "integer":
        values[option.name] = options.getInteger(option.name);
        break;
      case "number":
        values[option.name] = options.getNumber(option.name);
        break;
      case "boolean":
        values[option.name] = options.getBoolean(option.name);
        break;
      case "user":
        values[option.name] = options.getUser(option.name)?.id ?? null;
        break;
      case "channel":
        values[option.name] = options.getChannel(option.name)?.id ?? null;
        break;
      case "role":
        values[option.name] = options.getRole(option.name)?.id ?? null;
        break;
    }
  }
  return values;
}

/**
 * Turns a discord.js interaction into the router's plain invocation.
 * Returns null when the command is not one the bot still knows.
 */
export function toInvocation(
  interaction: ChatInputCommandInteraction<"cached">,
  definitions: CommandDefinition[] = COMMAND_DEFINITIONS,
): CommandInvocation | null {
  const definition = definitions.find((candidate) => candidate.name === interaction.commandName);
  if (!definition) return null;
  const subcommand = isPlainCommand(definition) ? null : interaction.options.getSubcommand(false);
  const leaf = resolveLeaf(definition, subcommand);
  if (!leaf) return null;

  const reply = async (payload: ReplyPayload): Promise<void> => {
    const body = {
      content: payload.content,
      embeds: payload.embeds as APIEmbed[] | undefined,
      // Command replies never ping: mentions are for display only.
      allowedMentions: payload.allowedMentions ?? { parse: [] },
    };
    // Discord requires a first response within three seconds; deferring
    // first keeps slow commands (a server ping, a bulk delete) working.
    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply({ flags: payload.ephemeral ? MessageFlags.Ephemeral : undefined });
    }
    await interaction.editReply(body);
  };

  return {
    commandName: definition.name,
    subcommand,
    userId: interaction.user.id,
    channelId: interaction.channelId,
    guildId: interaction.guildId,
    values: readOptionValues(interaction.options, leaf.options),
    reply,
  };
}

/** True when the audit log shows that the member was kicked just now. */
export async function wasKicked(ctx: BotContext, userId: string): Promise<boolean> {
  const entries = await ctx.discord.getAuditLogs({ type: AuditLogEvent.MemberKick, limit: 10 });
  const cutoff = Date.now() - KICK_EVIDENCE_MS;
  return entries.some((entry) => entry.targetId === userId && Date.parse(entry.createdAt) >= cutoff);
}

export function attachHandlers(
  client: Client,
  deps: { ctx: BotContext; router: CommandRouter; handlers: EventHandlers },
): void {
  const { ctx } = deps;
  const onFailure = (event: string) => (error: unknown) =>
    ctx.logger.error({ err: error, event }, "gateway event failed");

  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
    const invocation = toInvocation(interaction);
    if (!invocation) {
      void interaction
        .reply({ content: "This command is no longer available.", flags: MessageFlags.Ephemeral })
        .catch(onFailure("interaction"));
      return;
    }
    void deps.router.handle(invocation).catch(onFailure("interaction"));
  });

  client.on(Events.GuildMemberAdd, (member) => {
    if (member.guild.id !== ctx.guildId) return;
    void deps.handlers
      .memberJoin({
        userId: member.id,
        username: member.user.username,
        globalName: member.user.globalName,
        avatarUrl: member.user.displayAvatarURL(),
        hasCustomAvatar: member.user.avatar !== null,
        accountCreatedAt: member.user.createdAt,
        joinedAt: member.joinedAt ?? new Date(),
        isBot: member.user.bot,
      })
      .catch(onFailure("guildMemberAdd"));
  });

  client.on(Events.MessageCreate, (message) => {
    if (!message.inGuild() || message.guildId !== ctx.guildId) return;
    void deps.handlers
      .message({
        messageId: message.id,
        channelId: message.channelId,
        authorId: message.author.id,
        authorIsBot: message.author.bot,
        content: message.content,
        attachments: [...message.attachments.values()].map((attachment) => ({
          name: attachment.name,
          url: attachment.url,
        })),
        roleIds: message.member ? [...message.member.roles.cache.keys()] : [],
      })
      .catch(onFailure("messageCreate"));
  });

  client.on(Events.GuildMemberRemove, (member) => {
    if (member.guild.id !== ctx.guildId) return;
    void (async () => {
      // A kick and a voluntary leave look the same to the gateway.
      const kicked = await wasKicked(ctx, member.id).catch(() => false);
      await deps.handlers.memberRemove({ userId: member.id, kicked });
    })().catch(onFailure("guildMemberRemove"));
  });

  client.on(Events.GuildBanAdd, (ban) => {
    if (ban.guild.id !== ctx.guildId) return;
    void deps.handlers.memberBan({ userId: ban.user.id }).catch(onFailure("guildBanAdd"));
  });

  client.on(Events.Error, (error) => ctx.logger.error({ err: error }, "discord client error"));
}

/**
 * Registers the slash commands. Guild commands appear immediately, which is
 * what a single-guild deployment wants; global commands take up to an hour.
 */
export async function registerCommands(options: {
  token: string;
  clientId: string;
  guildId: string | null;
  definitions?: CommandDefinition[];
}): Promise<number> {
  const rest = new REST({ version: "10" }).setToken(options.token);
  const body = toDiscordPayloads(options.definitions ?? COMMAND_DEFINITIONS);
  const route = options.guildId
    ? Routes.applicationGuildCommands(options.clientId, options.guildId)
    : Routes.applicationCommands(options.clientId);
  await rest.put(route, { body });
  return body.length;
}
