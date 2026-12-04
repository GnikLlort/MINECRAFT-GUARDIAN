import { requireOwnerDiscordId } from "@guardian/config";
import { bootstrapOwner, getOwnerStatus, verifyOwner, type OwnerStatus } from "@guardian/permissions";
import { createWriter, describeError, isMain, withConsoleDatabase, type CommandOptions, type CommandResult } from "./lib/cli.js";

export type OwnerCommand = "status" | "sync" | "verify";

const USAGE = "Usage: pnpm owner:status | pnpm owner:sync | pnpm owner:verify";

function formatStatus(status: OwnerStatus): string[] {
  return [
    `OWNER_DISCORD_ID : ${status.envOwnerDiscordId}`,
    `Database owners  : ${status.databaseOwners.length === 0 ? "(none)" : status.databaseOwners.join(", ")}`,
    `Consistent       : ${status.consistent ? "yes" : "NO"}`,
    `Last bootstrap   : ${status.lastBootstrapAt ? status.lastBootstrapAt.toISOString() : "(never)"}`,
    `Guild configured : ${status.guildConfigured ? "yes" : "no"}`,
  ];
}

/**
 * Owner identity console commands. These run on the server console only;
 * there is no HTTP endpoint, Discord command or dashboard control that can
 * change the owner.
 */
export async function runOwnerCommand(command: string, options: CommandOptions = {}): Promise<CommandResult> {
  const out = createWriter(options.write);
  if (command !== "status" && command !== "sync" && command !== "verify") {
    out.line(`Unknown command "${command}".`);
    out.line(USAGE);
    return { exitCode: 2, lines: out.lines };
  }

  try {
    return await withConsoleDatabase("guardian-owner-cli", options, async (handle, config, logger) => {
      // Validate the immutable owner before touching the database.
      const ownerDiscordId = requireOwnerDiscordId(options.env ?? process.env);
      if (ownerDiscordId !== config.ownerDiscordId) throw new Error("Configuration changed while starting");

      if (command === "status") {
        const status = await getOwnerStatus(handle.db, ownerDiscordId);
        out.line("Owner status");
        for (const line of formatStatus(status)) out.line(`  ${line}`);
        return { exitCode: status.consistent ? 0 : 1, lines: out.lines };
      }

      if (command === "verify") {
        const result = await verifyOwner(handle.db, ownerDiscordId);
        out.line(result.message);
        if (!result.ok) for (const line of formatStatus(result.status)) out.line(`  ${line}`);
        return { exitCode: result.ok ? 0 : 1, lines: out.lines };
      }

      const result = await bootstrapOwner(
        handle.db,
        { ownerDiscordId, discordGuildId: config.discordGuildId },
        { actor: "console", logger, reason: "pnpm owner:sync" },
      );
      out.line(result.created ? `Owner ${result.ownerDiscordId} created.` : `Owner ${result.ownerDiscordId} already present.`);
      if (result.transferredFrom.length > 0) {
        out.line(`Ownership transferred from: ${result.transferredFrom.join(", ")}`);
        out.line("The previous owner's sessions were revoked.");
      }
      const after = await getOwnerStatus(handle.db, ownerDiscordId);
      if (!after.consistent) {
        out.line("Owner state is still inconsistent after the sync.");
        return { exitCode: 1, lines: out.lines };
      }
      return { exitCode: 0, lines: out.lines };
    });
  } catch (error) {
    out.line(`owner ${command} failed: ${describeError(error)}`);
    return { exitCode: 1, lines: out.lines };
  }
}

if (isMain(import.meta.url)) {
  const command = process.argv[2] ?? "";
  const result = await runOwnerCommand(command);
  process.exitCode = result.exitCode;
}
