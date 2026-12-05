import { economyCommand, giveawayCommand, levelCommand, ticketCommand } from "./community.js";
import { helpCommand, statusCommand } from "./general.js";
import { guardianCommand } from "./guardian.js";
import { minecraftCommand } from "./minecraft.js";
import { moderationAliasCommand, moderationCommand } from "./moderation.js";
import { adminCommand } from "./admin.js";
import { securityCommand } from "./security.js";
import type { CommandDefinition, CommandLeaf } from "./types.js";

export * from "./types.js";
export { parseDuration, formatDuration } from "./helpers.js";

/** Every slash command the bot registers. */
export const COMMAND_DEFINITIONS: CommandDefinition[] = [
  helpCommand,
  statusCommand,
  guardianCommand,
  adminCommand,
  moderationCommand,
  moderationAliasCommand,
  securityCommand,
  minecraftCommand,
  ticketCommand,
  giveawayCommand,
  economyCommand,
  levelCommand,
];

/** True when the command has no subcommands. */
export function isPlainCommand(definition: CommandDefinition): boolean {
  const only = definition.subcommands[0];
  return definition.subcommands.length === 1 && only !== undefined && only.name === null;
}

/** Resolves the leaf a command name and subcommand name refer to. */
export function resolveLeaf(definition: CommandDefinition, subcommand: string | null): CommandLeaf | null {
  if (isPlainCommand(definition)) return subcommand === null ? (definition.subcommands[0] ?? null) : null;
  return definition.subcommands.find((leaf) => leaf.name === subcommand) ?? null;
}
