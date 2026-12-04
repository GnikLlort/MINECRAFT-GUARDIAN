import { loadBotConfig, loadDotEnv } from "@guardian/config";
import { createLogger } from "@guardian/shared";
import { registerCommands } from "./client.js";

/**
 * Registers the slash commands with Discord.
 *
 * Run it after the bot's first deployment and whenever the command set
 * changes. `BOT_REGISTER_COMMANDS_ON_START=true` does the same on startup.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadBotConfig();
  const logger = createLogger({ service: "bot", level: config.logLevel });
  const global = process.argv.includes("--global");
  const count = await registerCommands({
    token: config.discordToken,
    clientId: config.discordClientId,
    guildId: global ? null : config.discordGuildId,
  });
  logger.info({ commands: count, scope: global ? "global" : "guild", guildId: config.discordGuildId }, "slash commands registered");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
