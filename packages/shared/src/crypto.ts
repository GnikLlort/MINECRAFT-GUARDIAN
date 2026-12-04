import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { AppError } from "./errors.js";

const MAGIC = Buffer.from("MG01", "ascii");
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
export const AES_KEY_BYTES = 32;

/**
 * Encrypts a buffer with AES-256-GCM.
 * Layout: "MG01" | iv(12) | tag(16) | ciphertext
 */
export function encryptAesGcm(plaintext: Buffer, key: Buffer): Buffer {
  assertKey(key);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

/** Decrypts a buffer produced by `encryptAesGcm`. Throws on tampering. */
export function decryptAesGcm(payload: Buffer, key: Buffer): Buffer {
  assertKey(key);
  if (payload.length < MAGIC.length + IV_LENGTH + TAG_LENGTH) {
    throw new AppError("VALIDATION", "Encrypted payload is truncated");
  }
  if (!payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new AppError("VALIDATION", "Encrypted payload has an unknown format");
  }
  const iv = payload.subarray(MAGIC.length, MAGIC.length + IV_LENGTH);
  const tag = payload.subarray(MAGIC.length + IV_LENGTH, MAGIC.length + IV_LENGTH + TAG_LENGTH);
  const ciphertext = payload.subarray(MAGIC.length + IV_LENGTH + TAG_LENGTH);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function assertKey(key: Buffer): void {
  if (key.length !== AES_KEY_BYTES) {
    throw new AppError("CONFIGURATION", `Encryption key must be exactly ${AES_KEY_BYTES} bytes`);
  }
}

export function hmacSha256(value: string, secret: string): string {
  return createHmac("sha256", secret).update(value, "utf8").digest("hex");
}
