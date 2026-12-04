import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ValidationError } from "./errors.js";

/** Discord snowflakes are 17-20 digit unsigned integers. Always strings. */
export const SNOWFLAKE_REGEX = /^\d{17,20}$/;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && SNOWFLAKE_REGEX.test(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function assertSnowflake(value: unknown, label = "Discord ID"): string {
  if (!isSnowflake(value)) {
    throw new ValidationError(`${label} must be a Discord snowflake (17-20 digits)`);
  }
  return value;
}

export function newId(): string {
  return randomUUID();
}

/** URL-safe high-entropy token (default 256 bits). */
export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** SHA-256 hex digest; used to store tokens without keeping the secret. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time string comparison that does not leak length through timing. */
export function safeEqual(a: string, b: string): boolean {
  const aHash = createHash("sha256").update(a).digest();
  const bHash = createHash("sha256").update(b).digest();
  return timingSafeEqual(aHash, bHash);
}

/**
 * Discord epoch (2015-01-01T00:00:00Z) in milliseconds. Used to derive a
 * creation timestamp from a snowflake when Discord does not provide one.
 */
export const DISCORD_EPOCH = 1420070400000;

export function snowflakeTimestamp(snowflake: string): Date {
  return new Date(Number(BigInt(snowflake) >> 22n) + DISCORD_EPOCH);
}
