import { loadBotConfig } from "@guardian/config";
import { registerCommands } from "../apps/bot/src/client.js";
import { createWriter, describeError, isMain, type CommandResult } from "./lib/cli.js";
import type { EnvSource } from "@guardian/config";

const USAGE = "Usage: pnpm commands:register [--global] [--dry-run]";

export interface RegisterCommandsOptions {
  env?: EnvSource;
  write?: (line: string) => void;
  /** Replaces the Discord REST call. Used by the tests. */
  register?: (input: { token: string; clientId: string; guildId: string | null }) => Promise<number>;
}

/**
 * Registers the bot's slash commands with Discord.
 *
 * Guild-scoped registration is instant and is the default; `--global` takes
 * up to an hour to propagate and is only useful when the bot is installed in
 * several guilds. `--dry-run` prints the payload without calling Discord.
 */
export async function runRegisterCommandsCommand(
  argv: string[],
  options: RegisterCommandsOptions = {},
): Promise<CommandResult> {
  const out = createWriter(options.write);
  const unknown = argv.filter((value) => value !== "--global" && value !== "--dry-run");
  if (unknown.length > 0) {
    out.line(`Unknown argument "${unknown[0]}".`);
    out.line(USAGE);
    return { exitCode: 2, lines: out.lines };
  }
  const global = argv.includes("--global");
  const dryRun = argv.includes("--dry-run");

  try {
    const config = loadBotConfig(options.env ?? process.env);
    const scope = global ? "global" : `guild ${config.discordGuildId}`;
    if (dryRun) {
      const { COMMAND_DEFINITIONS } = await import("../apps/bot/src/commands/index.js");
      const { toDiscordPayloads } = await import("../apps/bot/src/definitions.js");
      const payload = toDiscordPayloads(COMMAND_DEFINITIONS);
      out.line(`Would register ${payload.length} command(s) (${scope}):`);
      for (const command of payload) out.line(`  /${command.name} - ${command.description}`);
      return { exitCode: 0, lines: out.lines };
    }
    const register = options.register ?? registerCommands;
    const count = await register({
      token: config.discordToken,
      clientId: config.discordClientId,
      guildId: global ? null : config.discordGuildId,
    });
    out.line(`Registered ${count} command(s) (${scope}).`);
    return { exitCode: 0, lines: out.lines };
  } catch (error) {
    out.line(`commands:register failed: ${describeError(error)}`);
    return { exitCode: 1, lines: out.lines };
  }
}

if (isMain(import.meta.url)) {
  void runRegisterCommandsCommand(process.argv.slice(2)).then((result) => {
    process.exitCode = result.exitCode;
  });
}
