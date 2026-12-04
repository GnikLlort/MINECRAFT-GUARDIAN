import { createHash } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Pool } from "pg";
import {
  BACKUP_FILE_EXTENSION,
  BackupWriter,
  ChunkType,
  PARTIAL_FILE_EXTENSION,
  backupFooterSchema,
  backupManifestSchema,
  type BackupFooter,
  type BackupManifest,
} from "./format.js";
import { qualifiedName, quoteIdentifier, readCatalog, topologicalOrder, type CatalogTable } from "./catalog.js";

const FETCH_ROWS = 1000;
/** Flush a table chunk once the rows reach this many bytes of JSON. */
const CHUNK_TARGET_BYTES = 4 * 1024 * 1024;

export interface CreateBackupOptions {
  /** AES-256-GCM key (32 bytes). */
  key: Buffer;
  /** Directory the file is written to. Created with mode 0700 when missing. */
  directory: string;
  now?: Date;
  /** Overrides the generated file name. Must end with `.mgbak`. */
  fileName?: string;
}

export interface BackupResult {
  file: string;
  fileName: string;
  sizeBytes: number;
  /** SHA-256 of the complete file. */
  checksumSha256: string;
  manifest: BackupManifest;
  totalRows: number;
  durationMs: number;
}

/** `guardian-20261203T214500Z.mgbak` */
export function backupFileName(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return `guardian-${stamp}${BACKUP_FILE_EXTENSION}`;
}

/**
 * Writes an encrypted logical backup of the `public` schema.
 *
 * The dump runs in one read-only repeatable-read transaction, so every table
 * is captured at the same point in time. Rows are streamed through a cursor,
 * which keeps memory use bounded no matter how large a table is.
 */
export async function createBackup(pool: Pool, options: CreateBackupOptions): Promise<BackupResult> {
  const startedAt = performance.now();
  const now = options.now ?? new Date();
  const fileName = options.fileName ?? backupFileName(now);
  if (!fileName.endsWith(BACKUP_FILE_EXTENSION) || fileName.includes("/") || fileName.includes("\\")) {
    throw new TypeError(`Invalid backup file name: ${fileName}`);
  }
  await mkdir(options.directory, { recursive: true, mode: 0o700 });
  const file = join(options.directory, fileName);
  const partial = `${file}${PARTIAL_FILE_EXTENSION}`;

  const client = await pool.connect();
  let writer: BackupWriter | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const catalog = await readCatalog(client);
    const order = topologicalOrder(
      catalog.tables.map((table) => table.name),
      catalog.foreignKeys,
    );
    const byName = new Map(catalog.tables.map((table) => [table.name, table]));
    const meta = await client.query<{ database: string; version: string }>(
      "SELECT current_database() AS database, version() AS version",
    );

    writer = await BackupWriter.create(partial, options.key);
    const manifest = backupManifestSchema.parse({
      formatVersion: 1,
      createdAt: now.toISOString(),
      database: meta.rows[0]?.database ?? "",
      serverVersion: meta.rows[0]?.version ?? "",
      tables: order
        .map((name) => byName.get(name))
        .filter((table): table is CatalogTable => !!table && table.columns.length > 0)
        .map((table) => ({ name: table.name, columns: table.columns })),
    });
    const manifestPlaintext = Buffer.from(JSON.stringify(manifest), "utf8");
    await writer.writeChunk(ChunkType.Manifest, manifestPlaintext);

    const footerTables: BackupFooter["tables"] = [];
    let totalRows = 0;

    for (const { name } of manifest.tables) {
      const cursor = `guardian_backup_${footerTables.length}`;
      await client.query(
        `DECLARE ${quoteIdentifier(cursor)} NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS row FROM ${qualifiedName(name)} t`,
      );
      const tableDigest = createHash("sha256");
      let pending: string[] = [];
      let pendingBytes = 0;
      let rowCount = 0;
      let index = 0;

      const flush = async (last: boolean): Promise<void> => {
        if (!last && pending.length === 0) return;
        const rowsJson = `[${pending.join(",")}]`;
        const header = JSON.stringify({ table: name, index, last, rowCount: pending.length });
        const plaintext = Buffer.from(`${header}
${rowsJson}`, "utf8");
        tableDigest.update(createHash("sha256").update(plaintext).digest());
        await writer?.writeChunk(ChunkType.Table, plaintext);
        pending = [];
        pendingBytes = 0;
        index += 1;
      };

      for (;;) {
        const batch = await client.query<{ row: string }>(`FETCH ${FETCH_ROWS} FROM ${quoteIdentifier(cursor)}`);
        if (batch.rows.length === 0) break;
        for (const row of batch.rows) {
          pending.push(row.row);
          pendingBytes += row.row.length;
          rowCount += 1;
        }
        if (pendingBytes >= CHUNK_TARGET_BYTES) await flush(false);
      }
      await client.query(`CLOSE ${quoteIdentifier(cursor)}`);
      await flush(true);

      footerTables.push({ name, rowCount, sha256: tableDigest.digest("hex"), chunks: index });
      totalRows += rowCount;
    }
    await client.query("COMMIT");

    const footer = backupFooterSchema.parse({
      manifestSha256: createHash("sha256").update(manifestPlaintext).digest("hex"),
      totalRows,
      tables: footerTables,
    });
    await writer.writeChunk(ChunkType.Footer, Buffer.from(JSON.stringify(footer), "utf8"));
    const { sizeBytes, checksumSha256 } = await writer.close();
    writer = undefined;
    await rename(partial, file);
    return {
      file,
      fileName,
      sizeBytes,
      checksumSha256,
      manifest,
      totalRows,
      durationMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    await writer?.close().catch(() => undefined);
    await rm(partial, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
