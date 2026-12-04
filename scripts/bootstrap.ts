import { requireOwnerDiscordId } from "@guardian/config";
import { runMigrations } from "@guardian/database";
import { bootstrapOwner, getOwnerStatus } from "@guardian/permissions";
import { createWriter, describeError, isMain, withConsoleDatabase, type CommandOptions, type CommandResult } from "./lib/cli.js";

/**
 * One-shot setup for a fresh deployment: applies migrations and creates or
 * verifies the immutable owner. Safe to run repeatedly.
 */
export async function runBootstrapCommand(options: CommandOptions = {}): Promise<CommandResult> {
  const out = createWriter(options.write);
  try {
    return await withConsoleDatabase("guardian-bootstrap-cli", options, async (handle, config, logger) => {
      const ownerDiscordId = requireOwnerDiscordId(options.env ?? process.env);
      await runMigrations(handle.db);
      out.line("Migrations applied.");
      const result = await bootstrapOwner(
        handle.db,
        { ownerDiscordId, discordGuildId: config.discordGuildId },
        { actor: "console", logger, reason: "pnpm bootstrap" },
      );
      out.line(result.created ? `Owner ${result.ownerDiscordId} created.` : `Owner ${result.ownerDiscordId} verified.`);
      if (result.transferredFrom.length > 0) out.line(`Ownership transferred from: ${result.transferredFrom.join(", ")}`);
      const status = await getOwnerStatus(handle.db, ownerDiscordId);
      return { exitCode: status.consistent ? 0 : 1, lines: out.lines };
    });
  } catch (error) {
    out.line(`bootstrap failed: ${describeError(error)}`);
    return { exitCode: 1, lines: out.lines };
  }
}

if (isMain(import.meta.url)) {
  const result = await runBootstrapCommand();
  process.exitCode = result.exitCode;
}
