import { createHash } from "node:crypto";
import { open, type FileHandle } from "node:fs/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { AppError, decryptAesGcm, encryptAesGcm } from "@guardian/shared";
import { z } from "zod";

/**
 * On-disk format of a Guardian backup.
 *
 *   "MGBK1\n"
 *   chunk*   [type u8][payload length u32be][payload]
 *   payload  "MG01" | iv(12) | tag(16) | AES-256-GCM(gzip(plaintext))
 *
 * The first chunk is the manifest, the last chunk is the footer. Every chunk
 * is authenticated with its type and sequence number as additional data, so
 * chunks cannot be reordered, swapped or replayed between files. The footer
 * carries the row counts and digests, so a missing or altered footer means the
 * file was truncated or tampered with.
 */
export const BACKUP_MAGIC = Buffer.from("MGBK1\n", "ascii");
export const BACKUP_FORMAT_VERSION = 1;
export const BACKUP_FILE_EXTENSION = ".mgbak";
export const PARTIAL_FILE_EXTENSION = ".partial";

export const ChunkType = { Manifest: 1, Table: 2, Footer: 3 } as const;
export type ChunkType = (typeof ChunkType)[keyof typeof ChunkType];

const CHUNK_TYPES: readonly number[] = [ChunkType.Manifest, ChunkType.Table, ChunkType.Footer];
const CHUNK_PREFIX_BYTES = 5;
/** Largest encrypted payload accepted while reading. */
export const MAX_CHUNK_PAYLOAD_BYTES = 64 * 1024 * 1024;
/** Largest plaintext a chunk may expand to. Guards against decompression bombs. */
export const MAX_CHUNK_PLAINTEXT_BYTES = 256 * 1024 * 1024;

export class BackupFormatError extends AppError {
  constructor(message: string) {
    super("VALIDATION", message, { expose: true });
    this.name = "BackupFormatError";
  }
}

/* -------------------------------------------------------------------------- */
/* Manifest                                                                    */
/* -------------------------------------------------------------------------- */

export const backupColumnSchema = z.object({
  name: z.string().min(1),
  dataType: z.string().min(1),
  udtName: z.string().min(1),
});
export type BackupColumn = z.infer<typeof backupColumnSchema>;

export const backupTableSchema = z.object({
  name: z.string().min(1),
  columns: z.array(backupColumnSchema).min(1),
});
export type BackupTable = z.infer<typeof backupTableSchema>;

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * First chunk of a file. It describes the schema the dump was taken from; the
 * row counts and digests follow in the footer once every table is written.
 */
export const backupManifestSchema = z.object({
  formatVersion: z.literal(BACKUP_FORMAT_VERSION),
  createdAt: z.string().min(1),
  database: z.string(),
  serverVersion: z.string(),
  /** Tables in the order they must be restored (parents before children). */
  tables: z.array(backupTableSchema),
});
export type BackupManifest = z.infer<typeof backupManifestSchema>;

/** Last chunk of a file. Its absence means the file is truncated. */
export const backupFooterSchema = z.object({
  manifestSha256: sha256Schema,
  totalRows: z.number().int().nonnegative(),
  tables: z.array(
    z.object({
      name: z.string().min(1),
      rowCount: z.number().int().nonnegative(),
      /** SHA-256 over the concatenated chunk digests of the table. */
      sha256: sha256Schema,
      chunks: z.number().int().nonnegative(),
    }),
  ),
});
export type BackupFooter = z.infer<typeof backupFooterSchema>;

export interface TableChunkHeader {
  table: string;
  index: number;
  last: boolean;
  rowCount: number;
}

/* -------------------------------------------------------------------------- */
/* Chunk sealing                                                               */
/* -------------------------------------------------------------------------- */

function additionalData(type: ChunkType, sequence: number): Buffer {
  const aad = Buffer.alloc(CHUNK_PREFIX_BYTES);
  aad.writeUInt8(type, 0);
  aad.writeUInt32BE(sequence, 1);
  return aad;
}

/** Compresses, encrypts and frames one chunk. */
export function sealChunk(key: Buffer, type: ChunkType, sequence: number, plaintext: Buffer): Buffer {
  if (plaintext.length > MAX_CHUNK_PLAINTEXT_BYTES) {
    throw new BackupFormatError(`Chunk ${sequence} is too large (${plaintext.length} bytes)`);
  }
  const payload = encryptAesGcm(gzipSync(plaintext, { level: 6 }), key, additionalData(type, sequence));
  if (payload.length > MAX_CHUNK_PAYLOAD_BYTES) throw new BackupFormatError(`Chunk ${sequence} is too large to store`);
  const prefix = Buffer.alloc(CHUNK_PREFIX_BYTES);
  prefix.writeUInt8(type, 0);
  prefix.writeUInt32BE(payload.length, 1);
  return Buffer.concat([prefix, payload]);
}

/** Verifies, decrypts and decompresses one framed chunk. */
export function openChunk(key: Buffer, type: ChunkType, sequence: number, payload: Buffer): Buffer {
  let plaintext: Buffer;
  try {
    plaintext = gunzipSync(decryptAesGcm(payload, key, additionalData(type, sequence)), {
      maxOutputLength: MAX_CHUNK_PLAINTEXT_BYTES,
    });
  } catch (error) {
    if (error instanceof BackupFormatError) throw error;
    throw new BackupFormatError(
      `Chunk ${sequence} could not be decrypted. The file is damaged or the encryption key is wrong.`,
    );
  }
  return plaintext;
}

/** Splits a table chunk into its header and the exact JSON array of rows. */
export function parseTableChunk(plaintext: Buffer): { header: TableChunkHeader; rowsJson: string } {
  const newline = plaintext.indexOf(0x0a);
  if (newline < 0) throw new BackupFormatError("Table chunk has no header");
  let header: TableChunkHeader;
  try {
    header = JSON.parse(plaintext.subarray(0, newline).toString("utf8")) as TableChunkHeader;
  } catch {
    throw new BackupFormatError("Table chunk header is not valid JSON");
  }
  if (typeof header.table !== "string" || typeof header.index !== "number" || typeof header.last !== "boolean") {
    throw new BackupFormatError("Table chunk header is malformed");
  }
  const rowsJson = plaintext.subarray(newline + 1).toString("utf8");
  if (!rowsJson.startsWith("[") || !rowsJson.endsWith("]")) {
    throw new BackupFormatError(`Rows of table "${header.table}" are not a JSON array`);
  }
  return { header, rowsJson };
}

export function sha256Hex(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

/* -------------------------------------------------------------------------- */
/* Sequential writer                                                           */
/* -------------------------------------------------------------------------- */

export class BackupWriter {
  private sequence = 0;
  private bytesWritten = 0;
  private readonly digest = createHash("sha256");
  private closed = false;

  private constructor(
    private readonly handle: FileHandle,
    private readonly key: Buffer,
    readonly path: string,
  ) {}

  /** Creates a new file with mode 0600. Fails when the path already exists. */
  static async create(path: string, key: Buffer): Promise<BackupWriter> {
    const handle = await open(path, "wx", 0o600);
    const writer = new BackupWriter(handle, key, path);
    try {
      await writer.writeRaw(BACKUP_MAGIC);
    } catch (error) {
      await handle.close();
      throw error;
    }
    return writer;
  }

  private async writeRaw(buffer: Buffer): Promise<void> {
    await this.handle.write(buffer);
    this.digest.update(buffer);
    this.bytesWritten += buffer.length;
  }

  async writeChunk(type: ChunkType, plaintext: Buffer): Promise<void> {
    await this.writeRaw(sealChunk(this.key, type, this.sequence, plaintext));
    this.sequence += 1;
  }

  get sizeBytes(): number {
    return this.bytesWritten;
  }

  async close(): Promise<{ sizeBytes: number; checksumSha256: string }> {
    if (!this.closed) {
      this.closed = true;
      await this.handle.close();
    }
    return { sizeBytes: this.bytesWritten, checksumSha256: this.digest.digest("hex") };
  }
}

/* -------------------------------------------------------------------------- */
/* Sequential reader                                                           */
/* -------------------------------------------------------------------------- */

export interface ReadChunk {
  type: ChunkType;
  sequence: number;
  plaintext: Buffer;
}

export class BackupReader {
  private position = BACKUP_MAGIC.length;
  private sequence = 0;

  private constructor(
    private readonly handle: FileHandle,
    private readonly key: Buffer,
    private readonly fileSize: number,
    readonly path: string,
  ) {}

  static async open(path: string, key: Buffer): Promise<BackupReader> {
    const handle = await open(path, "r");
    try {
      const { size } = await handle.stat();
      const magic = Buffer.alloc(BACKUP_MAGIC.length);
      await readExact(handle, magic, 0);
      if (!magic.equals(BACKUP_MAGIC)) throw new BackupFormatError("Not a Guardian backup file");
      return new BackupReader(handle, key, size, path);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  get sizeBytes(): number {
    return this.fileSize;
  }

  /** Reads the next chunk, or `null` at the end of the file. */
  async next(): Promise<ReadChunk | null> {
    if (this.position >= this.fileSize) return null;
    const prefix = Buffer.alloc(CHUNK_PREFIX_BYTES);
    await readExact(this.handle, prefix, this.position);
    const type = prefix.readUInt8(0);
    const length = prefix.readUInt32BE(1);
    if (!CHUNK_TYPES.includes(type)) throw new BackupFormatError(`Unknown chunk type ${type}`);
    if (length > MAX_CHUNK_PAYLOAD_BYTES) throw new BackupFormatError("Chunk length is out of range");
    if (this.position + CHUNK_PREFIX_BYTES + length > this.fileSize) {
      throw new BackupFormatError("The backup file is truncated");
    }
    const payload = Buffer.alloc(length);
    await readExact(this.handle, payload, this.position + CHUNK_PREFIX_BYTES);
    this.position += CHUNK_PREFIX_BYTES + length;
    const sequence = this.sequence;
    this.sequence += 1;
    return { type: type as ChunkType, sequence, plaintext: openChunk(this.key, type as ChunkType, sequence, payload) };
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

async function readExact(handle: FileHandle, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead === 0) throw new BackupFormatError("The backup file is truncated");
    offset += bytesRead;
  }
}
