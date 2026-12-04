import {
  ApplicationCommandOptionType,
  ApplicationIntegrationType,
  InteractionContextType,
  type APIApplicationCommandOption,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import { isPlainCommand, type CommandDefinition, type CommandOption } from "./commands/index.js";

/** An option that can appear inside a subcommand (everything but subcommands). */
type BasicOption = Exclude<
  APIApplicationCommandOption,
  { type: ApplicationCommandOptionType.Subcommand | ApplicationCommandOptionType.SubcommandGroup }
>;
type StringOption = Extract<BasicOption, { type: ApplicationCommandOptionType.String }>;
type IntegerOption = Extract<BasicOption, { type: ApplicationCommandOptionType.Integer }>;
type NumberOption = Extract<BasicOption, { type: ApplicationCommandOptionType.Number }>;
type BooleanOption = Extract<BasicOption, { type: ApplicationCommandOptionType.Boolean }>;
type UserOption = Extract<BasicOption, { type: ApplicationCommandOptionType.User }>;
type ChannelOption = Extract<BasicOption, { type: ApplicationCommandOptionType.Channel }>;
type RoleOption = Extract<BasicOption, { type: ApplicationCommandOptionType.Role }>;

function stringChoices(option: CommandOption): { name: string; value: string }[] | undefined {
  if (!option.choices) return undefined;
  return option.choices.map((choice) => {
    if (typeof choice.value !== "string") {
      throw new TypeError(`Option "${option.name}" is a string option, so its choices must be strings`);
    }
    return { name: choice.name, value: choice.value };
  });
}

function numericChoices(option: CommandOption): { name: string; value: number }[] | undefined {
  if (!option.choices) return undefined;
  return option.choices.map((choice) => {
    if (typeof choice.value !== "number") {
      throw new TypeError(`Option "${option.name}" is a numeric option, so its choices must be numbers`);
    }
    return { name: choice.name, value: choice.value };
  });
}

function toOption(option: CommandOption): BasicOption {
  const base = { name: option.name, description: option.description, required: option.required ?? false };
  switch (option.type) {
    case "string": {
      const result: StringOption = { ...base, type: ApplicationCommandOptionType.String };
      const choices = stringChoices(option);
      if (choices) result.choices = choices;
      if (option.minLength !== undefined) result.min_length = option.minLength;
      if (option.maxLength !== undefined) result.max_length = option.maxLength;
      return result;
    }
    case "integer": {
      const result: IntegerOption = { ...base, type: ApplicationCommandOptionType.Integer };
      const choices = numericChoices(option);
      if (choices) result.choices = choices;
      if (option.minValue !== undefined) result.min_value = option.minValue;
      if (option.maxValue !== undefined) result.max_value = option.maxValue;
      return result;
    }
    case "number": {
      const result: NumberOption = { ...base, type: ApplicationCommandOptionType.Number };
      const choices = numericChoices(option);
      if (choices) result.choices = choices;
      if (option.minValue !== undefined) result.min_value = option.minValue;
      if (option.maxValue !== undefined) result.max_value = option.maxValue;
      return result;
    }
    case "boolean":
      return { ...base, type: ApplicationCommandOptionType.Boolean } satisfies BooleanOption;
    case "user":
      return { ...base, type: ApplicationCommandOptionType.User } satisfies UserOption;
    case "channel": {
      const result: ChannelOption = { ...base, type: ApplicationCommandOptionType.Channel };
      if (option.channelTypes) result.channel_types = option.channelTypes as ChannelOption["channel_types"];
      return result;
    }
    case "role":
      return { ...base, type: ApplicationCommandOptionType.Role } satisfies RoleOption;
  }
}

/**
 * Converts the command definitions into the JSON Discord expects.
 *
 * `default_member_permissions` is deliberately left unset: the application
 * role model decides who may run a command, and hiding a command from staff
 * who hold the application permission but not the matching Discord
 * permission would make the bot look broken.
 */
export function toDiscordPayload(definition: CommandDefinition): RESTPostAPIChatInputApplicationCommandsJSONBody {
  const options: APIApplicationCommandOption[] = isPlainCommand(definition)
    ? (definition.subcommands[0]?.options ?? []).map(toOption)
    : definition.subcommands.map((leaf) => ({
        type: ApplicationCommandOptionType.Subcommand,
        name: leaf.name ?? "",
        description: leaf.description,
        options: leaf.options.map(toOption),
      }));
  return {
    name: definition.name,
    description: definition.description,
    contexts: [InteractionContextType.Guild],
    integration_types: [ApplicationIntegrationType.GuildInstall],
    options,
  };
}

export function toDiscordPayloads(definitions: CommandDefinition[]): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return definitions.map(toDiscordPayload);
}
