import { join } from "node:path";
import {
  backupFileExists,
  createBackup,
  listBackupFiles,
  planRestore,
  pruneBackups,
  readManifest,
  restoreBackup,
  verifyBackupFile,
} from "@guardian/backup";
import { loadWorkerConfig, type WorkerConfig } from "@guardian/config";
import { createWriter, describeError, isMain, withConsoleDatabase, type CommandOptions, type CommandResult } from "./lib/cli.js";

const USAGE = `Usage:
  pnpm backup:create [--dir <path>]
  pnpm backup:list [--dir <path>]
  pnpm backup:verify [<file>]
  pnpm backup:restore <file> [--confirm]
  pnpm backup:prune [--dir <path>]`;

type BackupCommand = "create" | "list" | "verify" | "restore" | "prune";
const COMMANDS: readonly BackupCommand[] = ["create", "list", "verify", "restore", "prune"];

export interface BackupCommandOptions extends CommandOptions<WorkerConfig> {
  /** Overrides `BACKUP_DIR`. */
  directory?: string;
  now?: Date;
}

function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
  return value;
}

function positional(argv: string[]): string | undefined {
  return argv.find((value, index) => !value.startsWith("--") && argv[index - 1] !== "--dir");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

async function resolveFile(directory: string, requested: string | undefined): Promise<string> {
  if (requested) return requested.includes("/") ? requested : join(directory, requested);
  const files = await listBackupFiles(directory);
  const newest = files[0];
  if (!newest) throw new Error(`No backup found in ${directory}`);
  return newest.file;
}

/**
 * Encrypted database backups from the server console. `restore` replaces
 * every table of the `public` schema and therefore requires `--confirm`.
 */
export async function runBackupCommand(argv: string[], options: BackupCommandOptions = {}): Promise<CommandResult> {
  const out = createWriter(options.write);
  const command = argv[0];
  if (!command || !COMMANDS.includes(command as BackupCommand)) {
    out.line(command ? `Unknown command "${command}".` : "Missing command.");
    out.line(USAGE);
    return { exitCode: 2, lines: out.lines };
  }

  try {
    return await withConsoleDatabase<CommandResult, WorkerConfig>(
      "guardian-backup-cli",
      { ...options, loadConfig: options.loadConfig ?? loadWorkerConfig },
      async (handle, config) => {
        const directory = flagValue(argv, "--dir") ?? options.directory ?? config.backupDir;
        const now = options.now ?? new Date();

        if (command === "create") {
          const result = await createBackup(handle.pool, { key: config.backupEncryptionKey, directory, now });
          out.line(`Backup written: ${result.file}`);
          out.line(`  Size      : ${formatBytes(result.sizeBytes)} (${result.sizeBytes} bytes)`);
          out.line(`  Tables    : ${result.manifest.tables.length}`);
          out.line(`  Rows      : ${result.totalRows}`);
          out.line(`  Checksum  : ${result.checksumSha256}`);
          out.line(`  Duration  : ${result.durationMs} ms`);
          return { exitCode: 0, lines: out.lines };
        }

        if (command === "list") {
          const files = await listBackupFiles(directory);
          if (files.length === 0) {
            out.line(`No backups in ${directory}`);
            return { exitCode: 0, lines: out.lines };
          }
          for (const info of files) {
            try {
              const { manifest } = await readManifest(info.file, config.backupEncryptionKey);
              out.line(`${info.fileName}  ${formatBytes(info.sizeBytes)}  taken ${manifest.createdAt}  ${manifest.tables.length} tables`);
            } catch (error) {
              out.line(`${info.fileName}  ${formatBytes(info.sizeBytes)}  unreadable: ${describeError(error)}`);
            }
          }
          return { exitCode: 0, lines: out.lines };
        }

        if (command === "verify") {
          const file = await resolveFile(directory, positional(argv.slice(1)));
          if (!(await backupFileExists(file))) {
            out.line(`Backup file not found: ${file}`);
            return { exitCode: 1, lines: out.lines };
          }
          const report = await verifyBackupFile(file, config.backupEncryptionKey);
          out.line(`${report.ok ? "OK" : "FAILED"}  ${file}`);
          out.line(`  Size      : ${formatBytes(report.sizeBytes)}`);
          out.line(`  Rows      : ${report.rowsVerified}`);
          for (const error of report.errors) out.line(`  Error     : ${error}`);
          return { exitCode: report.ok ? 0 : 1, lines: out.lines };
        }

        if (command === "prune") {
          const result = await pruneBackups(directory, { retentionDays: config.backupRetentionDays, now });
          out.line(`Deleted ${result.deleted.length} file(s), kept ${result.kept.length}.`);
          for (const name of result.deleted) out.line(`  deleted ${name}`);
          return { exitCode: 0, lines: out.lines };
        }

        const requested = positional(argv.slice(1));
        if (!requested) {
          out.line("restore needs the backup file to restore.");
          out.line(USAGE);
          return { exitCode: 2, lines: out.lines };
        }
        const file = await resolveFile(directory, requested);
        if (!(await backupFileExists(file))) {
          out.line(`Backup file not found: ${file}`);
          return { exitCode: 1, lines: out.lines };
        }
        const plan = await planRestore(handle.pool, file, config.backupEncryptionKey);
        out.line(`Backup ${file}`);
        out.line(`  Taken     : ${plan.createdAt}`);
        out.line(`  Tables    : ${plan.tables.length}`);
        out.line(`  Rows      : ${plan.totalRows}`);
        for (const problem of plan.problems) out.line(`  Problem   : ${problem}`);
        if (plan.problems.length > 0) {
          out.line("The backup does not match this database. Nothing was changed.");
          return { exitCode: 1, lines: out.lines };
        }
        if (!argv.includes("--confirm")) {
          out.line("Restoring replaces every table of the public schema.");
          out.line("Re-run the command with --confirm to proceed.");
          return { exitCode: 2, lines: out.lines };
        }
        const report = await restoreBackup(handle.pool, { file, key: config.backupEncryptionKey, confirm: true });
        out.line(`Restored ${report.rowsRestored} rows into ${report.tables.length} tables in ${report.durationMs} ms.`);
        return { exitCode: 0, lines: out.lines };
      },
    );
  } catch (error) {
    out.line(`backup ${command} failed: ${describeError(error)}`);
    return { exitCode: 1, lines: out.lines };
  }
}

if (isMain(import.meta.url)) {
  const result = await runBackupCommand(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
