import { open, readdir, rm, stat } from "node:fs/promises";
import type { Pool } from "pg";
import { AppError } from "@guardian/shared";
import { compareCatalog, isRestoreOrderValid, qualifiedName, quoteIdentifier, readCatalog } from "./catalog.js";
import { BackupReader, ChunkType, parseTableChunk } from "./format.js";
import { verifyBackupFile } from "./verify.js";

const INSERT_BATCH_ROWS = 1000;
const INSERT_BATCH_BYTES = 4 * 1024 * 1024;

export interface RestorePlan {
  file: string;
  sizeBytes: number;
  createdAt: string;
  database: string;
  tables: { name: string; rowCount: number }[];
  /** Column names per table, used to build the INSERT statements. */
  columns: Map<string, string[]>;
  totalRows: number;
  /** Empty when the backup matches the live schema. */
  problems: string[];
}

export interface RestoreOptions {
  file: string;
  key: Buffer;
  /**
   * Must be true. Restoring replaces the entire contents of the `public`
   * schema, so the caller has to confirm explicitly.
   */
  confirm: boolean;
  /** Written to the audit log as the actor. */
  actor?: string;
}

export interface RestoreReport extends RestorePlan {
  rowsRestored: number;
  durationMs: number;
}

/** Verifies a backup and checks it against the live schema without writing. */
export async function planRestore(pool: Pool, file: string, key: Buffer): Promise<RestorePlan> {
  const report = await verifyBackupFile(file, key);
  if (!report.ok || !report.manifest || !report.footer) {
    throw new AppError("VALIDATION", `The backup did not pass verification: ${report.errors.join("; ")}`, { expose: true });
  }
  const catalog = await readCatalog(pool);
  const problems = compareCatalog(report.manifest.tables, catalog);
  if (!isRestoreOrderValid(
    report.manifest.tables.map((table) => table.name),
    catalog.foreignKeys,
  )) {
    problems.push("the table order of the backup does not satisfy the current foreign keys");
  }
  const counts = new Map(report.footer.tables.map((table) => [table.name, table.rowCount]));
  return {
    file,
    sizeBytes: report.sizeBytes,
    createdAt: report.manifest.createdAt,
    database: report.manifest.database,
    tables: report.manifest.tables.map((table) => ({ name: table.name, rowCount: counts.get(table.name) ?? 0 })),
    columns: new Map(report.manifest.tables.map((table) => [table.name, table.columns.map((column) => column.name)])),
    totalRows: report.footer.totalRows,
    problems,
  };
}

/**
 * Replaces the `public` schema with the contents of a verified backup.
 *
 * The whole restore is one transaction: either every table is replaced or the
 * database is left untouched. The `drizzle` and `pgboss` schemas are never
 * touched, and sequences are advanced past the restored rows.
 */
export async function restoreBackup(pool: Pool, options: RestoreOptions): Promise<RestoreReport> {
  const startedAt = performance.now();
  if (!options.confirm) {
    throw new AppError("VALIDATION", "Restoring replaces every table of the public schema; pass confirm to proceed", {
      expose: true,
    });
  }
  const plan = await planRestore(pool, options.file, options.key);
  if (plan.problems.length > 0) {
    throw new AppError(
      "VALIDATION",
      `The backup does not match the current database schema: ${plan.problems.join("; ")}. Apply the same migrations before restoring.`,
      { expose: true },
    );
  }

  const client = await pool.connect();
  let rowsRestored = 0;
  try {
    await client.query("BEGIN");
    const names = plan.tables.map((table) => table.name);
    if (names.length > 0) {
      await client.query(`TRUNCATE TABLE ${names.map(qualifiedName).join(", ")} RESTART IDENTITY CASCADE`);
    }

    const reader = await BackupReader.open(options.file, options.key);
    try {
      let current: { table: string; columns: string[]; rows: string[]; bytes: number; rowCount: number } | null = null;

      const flush = async (): Promise<void> => {
        if (!current || current.rows.length === 0) return;
        const sql = `INSERT INTO ${qualifiedName(current.table)} (${current.columns.map(quoteIdentifier).join(", ")})
                     SELECT * FROM jsonb_populate_recordset(NULL::${qualifiedName(current.table)}, $1::jsonb)`;
        await client.query(sql, [`[${current.rows.join(",")}]`]);
        rowsRestored += current.rowCount;
        current.rows = [];
        current.bytes = 0;
        current.rowCount = 0;
      };

      for (;;) {
        const chunk = await reader.next();
        if (!chunk) break;
        if (chunk.type === ChunkType.Manifest) continue;
        if (chunk.type === ChunkType.Footer) continue;
        const { header, rowsJson } = parseTableChunk(chunk.plaintext);
        if (!current || current.table !== header.table) {
          await flush();
          const table = plan.tables.find((entry) => entry.name === header.table);
          if (!table) throw new AppError("VALIDATION", `Unexpected table "${header.table}" in the backup`, { expose: true });
          const columns = tableColumns(plan, header.table);
          current = { table: header.table, columns, rows: [], bytes: 0, rowCount: 0 };
        }
        // The rows text is passed to PostgreSQL unchanged, so numeric and
        // timestamp values keep their exact representation.
        const body = rowsJson.slice(1, -1).trim();
        if (body.length > 0) {
          current.rows.push(body);
          current.bytes += body.length;
          current.rowCount += header.rowCount;
          if (current.rowCount >= INSERT_BATCH_ROWS || current.bytes >= INSERT_BATCH_BYTES) await flush();
        }
      }
      await flush();
    } finally {
      await reader.close();
    }

    for (const sequence of await sequencesOf(client, names)) {
      await client.query(
        `SELECT setval($1::regclass, COALESCE(MAX(${quoteIdentifier(sequence.column)}), 1), MAX(${quoteIdentifier(sequence.column)}) IS NOT NULL)
           FROM ${qualifiedName(sequence.table)}`,
        [sequence.sequence],
      );
    }

    await client.query(
      `INSERT INTO public.audit_logs (actor_id, actor_type, action, target_type, target_id, result, metadata)
       VALUES ($1, 'console', 'backup.restored', 'backup', $2, 'success', $3::jsonb)`,
      [
        options.actor ?? "console",
        options.file.split("/").pop() ?? options.file,
        JSON.stringify({ tables: plan.tables.length, rows: plan.totalRows, createdAt: plan.createdAt }),
      ],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  return { ...plan, rowsRestored, durationMs: Math.round(performance.now() - startedAt) };
}

function tableColumns(plan: RestorePlan, table: string): string[] {
  const columns = plan.columns.get(table);
  if (!columns) throw new AppError("VALIDATION", `No columns known for table "${table}"`, { expose: true });
  return columns;
}

async function sequencesOf(
  client: { query: (text: string, values?: unknown[]) => Promise<unknown> },
  tables: string[],
): Promise<{ table: string; column: string; sequence: string }[]> {
  if (tables.length === 0) return [];
  const result = (await client.query(
    `SELECT c.relname AS table_name,
            a.attname AS column_name,
            pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS sequence
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY($1::text[])
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`,
    [tables],
  )) as { rows: { table_name: string; column_name: string; sequence: string }[] };
  return result.rows.map((row) => ({ table: row.table_name, column: row.column_name, sequence: row.sequence }));
}

/* -------------------------------------------------------------------------- */
/* Directory helpers                                                           */
/* -------------------------------------------------------------------------- */

export interface BackupFileInfo {
  file: string;
  fileName: string;
  sizeBytes: number;
  modifiedAt: Date;
}

/** Lists `*.mgbak` files, newest first. */
export async function listBackupFiles(directory: string): Promise<BackupFileInfo[]> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const files: BackupFileInfo[] = [];
  for (const entry of entries.filter((name) => name.endsWith(".mgbak")).sort()) {
    const file = `${directory.replace(/\/+$/, "")}/${entry}`;
    const stats = await stat(file);
    if (!stats.isFile()) continue;
    files.push({ file, fileName: entry, sizeBytes: stats.size, modifiedAt: stats.mtime });
  }
  return files.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime() || b.fileName.localeCompare(a.fileName));
}

export interface PruneResult {
  deleted: string[];
  kept: string[];
}

/** Deletes backups older than the retention period and stale partial files. */
export async function pruneBackups(
  directory: string,
  options: { retentionDays: number; now?: Date },
): Promise<PruneResult> {
  const now = options.now ?? new Date();
  const cutoff = now.getTime() - options.retentionDays * 24 * 3600_000;
  const deleted: string[] = [];
  const kept: string[] = [];
  for (const info of await listBackupFiles(directory)) {
    if (info.modifiedAt.getTime() < cutoff) {
      await rm(info.file, { force: true });
      deleted.push(info.fileName);
    } else {
      kept.push(info.fileName);
    }
  }
  let entries: string[] = [];
  try {
    entries = await readdir(directory);
  } catch {
    entries = [];
  }
  for (const entry of entries.filter((name) => name.endsWith(".partial"))) {
    const file = `${directory.replace(/\/+$/, "")}/${entry}`;
    const stats = await stat(file);
    // A partial file older than a day is left over from a crashed run.
    if (stats.mtime.getTime() < now.getTime() - 24 * 3600_000) {
      await rm(file, { force: true });
      deleted.push(entry);
    }
  }
  return { deleted, kept };
}

/** True when the file exists and can be opened for reading. */
export async function backupFileExists(file: string): Promise<boolean> {
  try {
    const handle = await open(file, "r");
    await handle.close();
    return true;
  } catch {
    return false;
  }
}
