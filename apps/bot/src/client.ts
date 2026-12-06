import {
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
import type { BotRuntime } from "./runtime.js";
import { toDiscordPayloads } from "./definitions.js";
import { wasKicked } from "./audit.js";
import type { CachedMessage } from "./events.js";
import type { CommandInvocation } from "./router.js";

export { wasKicked } from "./audit.js";

/** How many recent messages are remembered for the delete / edit logs. */
const MESSAGE_CACHE_LIMIT = 1000;

export function createClient(options: { enableMessageContentIntent: boolean }): Client {
  const intents = [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessageReactions,
  ];
  if (options.enableMessageContentIntent) intents.push(GatewayIntentBits.MessageContent);
  // Reactions on messages older than the cache arrive as partials and are
  // fetched when they are handled.
  return new Client({ intents, partials: [Partials.GuildMember, Partials.Message, Partials.Reaction] });
}

/** Reads the declared options from an interaction. Missing options are null. */
export function readOptionValues(
  options: Pick<
    CommandInteractionOptionResolver,
    "getString" | "getInteger" | "getNumber" | "getBoolean" | "getUser" | "getChannel" | "getRole"
  >,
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
    // Discord.js returns null for an omitted optional option. Zod optional()
    // schemas expect undefined (not null), so normalize the adapter value.
    if (option.required === false && values[option.name] === null) {
      delete values[option.name];
    }
  }
  return values;
}

/**
 * Turns a discord.js interaction into the router's plain invocation.
 * Returns null when the command is not one the bot still knows.
 */
export async function toInvocation(
  interaction: ChatInputCommandInteraction<"cached">,
  definitions: CommandDefinition[] = COMMAND_DEFINITIONS,
): Promise<CommandInvocation | null> {
  const definition = definitions.find((candidate) => candidate.name === interaction.commandName);
  if (!definition) return null;
  const subcommand = isPlainCommand(definition) ? null : interaction.options.getSubcommand(false);
  const leaf = resolveLeaf(definition, subcommand);
  if (!leaf) return null;

  // Acknowledge before tenant lookup, authorization, and command execution.
  // Discord expires unacknowledged interactions after three seconds.
  if (!interaction.deferred && !interaction.replied) {
    await interaction.deferReply({ flags: leaf.public ? undefined : MessageFlags.Ephemeral });
  }

  const reply = async (payload: ReplyPayload): Promise<void> => {
    const body = {
      content: payload.content,
      embeds: payload.embeds as APIEmbed[] | undefined,
      // Command replies never ping: mentions are for display only.
      allowedMentions: payload.allowedMentions ?? { parse: [] },
    };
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

export function attachHandlers(client: Client, deps: { runtime: BotRuntime }): void {
  const { runtime } = deps;
  const onFailure = (event: string) => (error: unknown) =>
    runtime.logger.error({ err: error, event }, "gateway event failed");
  // A deleted message cannot be fetched any more, so the bot remembers the
  // messages it has seen. Only the most recent ones are kept.
  const recent = new Map<string, CachedMessage>();
  const remember = (id: string, message: CachedMessage): void => {
    recent.set(id, message);
    if (recent.size > MESSAGE_CACHE_LIMIT) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  };

  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand() || !interaction.inCachedGuild()) return;
    const commandInteraction = interaction;
    void (async () => {
      const invocation = await toInvocation(commandInteraction);
      if (!invocation) {
        await commandInteraction.reply({
          content: "This command is no longer available.",
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const handled = await runtime.handle(invocation.guildId, async (tenantRuntime) => {
        await tenantRuntime.router.handle(invocation);
      });
      if (!handled) {
        await invocation.reply({ content: "Guardian is not configured for this server." });
      }
    })().catch((error: unknown) => {
      onFailure("interaction")(error);
      if (commandInteraction.deferred && !commandInteraction.replied) {
        void commandInteraction
          .editReply({ content: "Something went wrong while handling that command." })
          .catch(onFailure("interactionReply"));
      }
    });
  });

  client.on(Events.GuildMemberAdd, (member) => {
    void runtime
      .handle(member.guild.id, async (tenantRuntime) => {
        await tenantRuntime.handlers.memberJoin({
          userId: member.id,
          username: member.user.username,
          globalName: member.user.globalName,
          avatarUrl: member.user.displayAvatarURL(),
          hasCustomAvatar: member.user.avatar !== null,
          accountCreatedAt: member.user.createdAt,
          joinedAt: member.joinedAt ?? new Date(),
          isBot: member.user.bot,
        });
      })
      .catch(onFailure("guildMemberAdd"));
  });

  client.on(Events.MessageCreate, (message) => {
    if (!message.inGuild()) return;
    remember(message.id, {
      authorId: message.author.id,
      content: message.content,
      attachmentNames: [...message.attachments.values()].map((attachment) => attachment.name),
    });
    void runtime
      .handle(message.guildId, async (tenantRuntime) => {
        await tenantRuntime.handlers.message({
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
        });
      })
      .catch(onFailure("messageCreate"));
  });

  client.on(Events.MessageDelete, (message) => {
    if (!message.inGuild()) return;
    const cached = recent.get(message.id) ?? null;
    recent.delete(message.id);
    void runtime
      .handle(message.guildId, async (tenantRuntime) => {
        await tenantRuntime.handlers.messageDelete({
          messageId: message.id,
          channelId: message.channelId,
          cached,
        });
      })
      .catch(onFailure("messageDelete"));
  });

  client.on(Events.MessageBulkDelete, (messages, channel) => {
    if (!channel.guildId) return;
    const ids = [...messages.keys()];
    for (const id of ids) recent.delete(id);
    void runtime
      .handle(channel.guildId, async (tenantRuntime) => {
        await tenantRuntime.handlers.messageBulkDelete({ channelId: channel.id, messageIds: ids });
      })
      .catch(onFailure("messageBulkDelete"));
  });

  client.on(Events.MessageUpdate, (_previous, incoming) => {
    void (async () => {
      let message = incoming;
      if (message.partial) {
        try {
          message = await message.fetch();
        } catch (error) {
          runtime.logger.warn(
            { err: error, messageId: incoming.id, guildId: incoming.guildId },
            "could not fetch partial message update; skipping it",
          );
          return;
        }
      }
      if (!message.inGuild() || !message.author) return;
      const cached = recent.get(message.id) ?? null;
      remember(message.id, {
        authorId: message.author.id,
        content: message.content,
        attachmentNames: [...message.attachments.values()].map((attachment) => attachment.name),
      });
      await runtime.handle(message.guildId, async (tenantRuntime) => {
        await tenantRuntime.handlers.messageUpdate({
          messageId: message.id,
          channelId: message.channelId,
          authorId: message.author.id,
          content: message.content,
          previousContent: cached?.content ?? null,
        });
      });
    })().catch(onFailure("messageUpdate"));
  });

  client.on(Events.MessageReactionAdd, (reaction, user) => {
    const guildId = reaction.message.guildId;
    if (!guildId) return;
    void runtime
      .handle(guildId, async (tenantRuntime) => {
        const full = reaction.partial ? await reaction.fetch() : reaction;
        const message = full.message.partial ? await full.message.fetch() : full.message;
        if (message.author === null || message.author.bot) return;
        await tenantRuntime.handlers.reactionAdd({
          messageId: message.id,
          channelId: message.channelId,
          authorId: message.author.id,
          content: message.content,
          emoji: full.emoji.toString(),
          stars: full.count,
          userId: user.id,
          userIsBot: user.bot,
        });
      })
      .catch(onFailure("messageReactionAdd"));
  });

  client.on(Events.GuildMemberRemove, (member) => {
    void runtime
      .handle(member.guild.id, async (tenantRuntime) => {
        const kicked = await wasKicked(tenantRuntime.ctx, member.id).catch(() => false);
        await tenantRuntime.handlers.memberRemove({ userId: member.id, kicked });
      })
      .catch(onFailure("guildMemberRemove"));
  });

  client.on(Events.GuildBanAdd, (ban) => {
    void runtime
      .handle(ban.guild.id, async (tenantRuntime) => {
        await tenantRuntime.handlers.memberBan({ userId: ban.user.id });
      })
      .catch(onFailure("guildBanAdd"));
  });

  client.on(Events.Error, (error) => runtime.logger.error({ err: error }, "discord client error"));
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
