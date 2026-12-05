import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveMigrationsFolder, runMigrations } from "@guardian/database";
import {
  createWriter,
  describeError,
  isMain,
  withConsoleDatabase,
  type CommandOptions,
  type CommandResult,
} from "./lib/cli.js";

interface Journal {
  entries: { idx: number; tag: string; when: number }[];
}

interface MigrationFile {
  tag: string;
  hash: string;
}

/** Reads the migration journal and hashes each SQL file the way Drizzle does. */
export function readMigrationFiles(folder = resolveMigrationsFolder()): MigrationFile[] {
  const journal = JSON.parse(readFileSync(join(folder, "meta", "_journal.json"), "utf8")) as Journal;
  return journal.entries.map((entry) => ({
    tag: entry.tag,
    hash: createHash("sha256")
      .update(readFileSync(join(folder, `${entry.tag}.sql`), "utf8"))
      .digest("hex"),
  }));
}

/** Lists migrations and whether the database has applied them. */
export async function runMigrateStatus(
  options: CommandOptions & { folder?: string } = {},
): Promise<CommandResult & { pending: string[] }> {
  const out = createWriter(options.write);
  const folder = options.folder ?? resolveMigrationsFolder();
  const files = readMigrationFiles(folder);
  return withConsoleDatabase(
    "guardian-migrate-cli",
    { ...options, databaseRole: "migration" },
    async (handle) => {
      const applied = await handle.pool
        .query<{ hash: string }>("SELECT hash FROM drizzle.__drizzle_migrations")
        .then((result) => new Set(result.rows.map((row) => row.hash)))
        .catch(() => new Set<string>());
      const pending: string[] = [];
      out.line("Migrations");
      for (const file of files) {
        const isApplied = applied.has(file.hash);
        if (!isApplied) pending.push(file.tag);
        out.line(`  ${isApplied ? "applied" : "PENDING"}  ${file.tag}`);
      }
      out.line(pending.length === 0 ? "Database is up to date." : `${pending.length} migration(s) pending.`);
      return { exitCode: 0, lines: out.lines, pending };
    },
  );
}

/** Applies every pending migration, or reports status with `--status`. */
export async function runMigrateCommand(
  argv: string[],
  options: CommandOptions & { folder?: string } = {},
): Promise<CommandResult> {
  const out = createWriter(options.write);
  if (argv.includes("--status")) return runMigrateStatus(options);

  try {
    await withConsoleDatabase(
      "guardian-migrate-cli",
      { ...options, databaseRole: "migration" },
      async (handle, _config, logger) => {
        await runMigrations(handle.db, options.folder ?? resolveMigrationsFolder());
        logger.info("migrations applied");
      },
    );
    out.line("Migrations applied.");
    return { exitCode: 0, lines: out.lines };
  } catch (error) {
    out.line(`migration failed: ${describeError(error)}`);
    return { exitCode: 1, lines: out.lines };
  }
}

if (isMain(import.meta.url)) {
  const result = await runMigrateCommand(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
