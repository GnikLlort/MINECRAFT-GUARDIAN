import { createHash } from "node:crypto";
import {
  BackupReader,
  ChunkType,
  backupFooterSchema,
  backupManifestSchema,
  parseTableChunk,
  sha256Hex,
  type BackupFooter,
  type BackupManifest,
} from "./format.js";

export interface VerificationReport {
  ok: boolean;
  file: string;
  sizeBytes: number;
  manifest: BackupManifest | null;
  footer: BackupFooter | null;
  rowsVerified: number;
  errors: string[];
}

/** Reads and decrypts only the manifest chunk. */
export async function readManifest(file: string, key: Buffer): Promise<{ manifest: BackupManifest; sizeBytes: number }> {
  const reader = await BackupReader.open(file, key);
  try {
    const first = await reader.next();
    if (!first || first.type !== ChunkType.Manifest) throw new Error("The backup file has no manifest");
    return { manifest: backupManifestSchema.parse(JSON.parse(first.plaintext.toString("utf8"))), sizeBytes: reader.sizeBytes };
  } finally {
    await reader.close();
  }
}

/**
 * Decrypts every chunk, checks the authenticated structure and compares the
 * row counts and digests with the footer. A wrong key, a modified byte, a
 * reordered chunk or a truncated file all make `ok` false.
 */
export async function verifyBackupFile(file: string, key: Buffer): Promise<VerificationReport> {
  const errors: string[] = [];
  let manifest: BackupManifest | null = null;
  let footer: BackupFooter | null = null;
  let manifestPlaintext: Buffer | null = null;
  let sizeBytes = 0;
  let rowsVerified = 0;

  const tableState = new Map<string, { rows: number; chunks: number; digest: ReturnType<typeof createHash> }>();
  const expectedOrder: string[] = [];
  let chunk: Awaited<ReturnType<BackupReader["next"]>> = null;

  let reader: BackupReader;
  try {
    reader = await BackupReader.open(file, key);
  } catch (error) {
    return { ok: false, file, sizeBytes: 0, manifest: null, footer: null, rowsVerified: 0, errors: [describe(error)] };
  }

  try {
    sizeBytes = reader.sizeBytes;
    while ((chunk = await reader.next()) !== null) {
      if (chunk.sequence === 0) {
        if (chunk.type !== ChunkType.Manifest) {
          errors.push("The first chunk is not a manifest");
          continue;
        }
        manifestPlaintext = chunk.plaintext;
        try {
          manifest = backupManifestSchema.parse(JSON.parse(chunk.plaintext.toString("utf8")));
          for (const table of manifest.tables) {
            expectedOrder.push(table.name);
            tableState.set(table.name, { rows: 0, chunks: 0, digest: createHash("sha256") });
          }
        } catch (error) {
          errors.push(`The manifest is invalid: ${describe(error)}`);
        }
        continue;
      }

      if (chunk.type === ChunkType.Manifest) {
        errors.push(`Unexpected manifest at chunk ${chunk.sequence}`);
        continue;
      }

      if (chunk.type === ChunkType.Footer) {
        if (footer) errors.push("The file contains more than one footer");
        try {
          footer = backupFooterSchema.parse(JSON.parse(chunk.plaintext.toString("utf8")));
        } catch (error) {
          errors.push(`The footer is invalid: ${describe(error)}`);
        }
        continue;
      }

      const { header, rowsJson } = parseTableChunk(chunk.plaintext);
      const state = tableState.get(header.table);
      if (!state) {
        errors.push(`Chunk ${chunk.sequence} belongs to unknown table "${header.table}"`);
        continue;
      }
      if (header.index !== state.chunks) {
        errors.push(`Chunk ${chunk.sequence} of table "${header.table}" is out of order`);
        continue;
      }
      let rowsInChunk = 0;
      try {
        const rows = JSON.parse(rowsJson) as unknown[];
        if (!Array.isArray(rows)) throw new Error("not an array");
        rowsInChunk = rows.length;
      } catch {
        errors.push(`Rows of table "${header.table}" chunk ${header.index} are not valid JSON`);
        continue;
      }
      if (rowsInChunk !== header.rowCount) {
        errors.push(`Row count of table "${header.table}" chunk ${header.index} does not match its header`);
      }
      state.rows += rowsInChunk;
      state.chunks += 1;
      state.digest.update(createHash("sha256").update(chunk.plaintext).digest());
      rowsVerified += rowsInChunk;
    }
  } catch (error) {
    errors.push(describe(error));
  } finally {
    await reader.close();
  }

  if (chunk === null && !footer) errors.push("The backup file has no footer; it is truncated");
  if (manifest && manifestPlaintext && footer) {
    if (sha256Hex(manifestPlaintext) !== footer.manifestSha256) errors.push("The manifest does not match the footer digest");
    const footerNames = footer.tables.map((table) => table.name);
    if (footerNames.join(",") !== expectedOrder.join(",")) {
      errors.push("The footer lists different tables than the manifest");
    }
    for (const expected of footer.tables) {
      const state = tableState.get(expected.name);
      if (!state) continue;
      if (state.rows !== expected.rowCount) {
        errors.push(`Table "${expected.name}" has ${state.rows} rows, the footer says ${expected.rowCount}`);
      }
      if (state.chunks !== expected.chunks) {
        errors.push(`Table "${expected.name}" has ${state.chunks} chunks, the footer says ${expected.chunks}`);
      }
      if (state.digest.digest("hex") !== expected.sha256) {
        errors.push(`Table "${expected.name}" does not match its digest`);
      }
    }
    if (rowsVerified !== footer.totalRows) errors.push("The total row count does not match the footer");
  }

  return { ok: errors.length === 0, file, sizeBytes, manifest, footer, rowsVerified, errors };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
