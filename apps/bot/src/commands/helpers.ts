import { ValidationError } from "@guardian/shared";

const DURATION_PATTERN = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;
const UNIT_SECONDS = { d: 86_400, h: 3_600, m: 60, s: 1 } as const;

/** Discord's maximum communication timeout. */
export const MAX_TIMEOUT_SECONDS = 28 * 24 * 3_600;

/**
 * Parses `1d2h30m`, `10m`, `45s` and similar into whole seconds.
 * A bare number is rejected: the unit is always required.
 */
export function parseDuration(value: string, maxSeconds = MAX_TIMEOUT_SECONDS): number {
  const match = DURATION_PATTERN.exec(value.trim());
  const parts = match?.slice(1).map((part) => (part === undefined ? 0 : Number(part))) ?? null;
  if (!parts) {
    throw new ValidationError("Duration must look like 30s, 10m, 2h or 1d12h");
  }
  const seconds = parts.reduce(
    (total, part, index) => total + part * UNIT_SECONDS[(["d", "h", "m", "s"] as const)[index] ?? "s"],
    0,
  );
  if (seconds < 1) throw new ValidationError("Duration must be at least 1 second");
  if (seconds > maxSeconds) {
    throw new ValidationError(`Duration must not exceed ${formatDuration(maxSeconds)}`);
  }
  return seconds;
}

/** `90061` -> `1d 1h 1m 1s`. */
export function formatDuration(seconds: number): string {
  let remaining = Math.max(0, Math.floor(seconds));
  const parts: string[] = [];
  for (const [unit, size] of Object.entries(UNIT_SECONDS)) {
    const amount = Math.floor(remaining / size);
    if (amount > 0) {
      parts.push(`${amount}${unit}`);
      remaining -= amount * size;
    }
  }
  return parts.length > 0 ? parts.join(" ") : "0s";
}

/** Discord relative timestamp, for example `<t:1700000000:R>`. */
export function relativeTime(date: Date): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:R>`;
}

export function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
