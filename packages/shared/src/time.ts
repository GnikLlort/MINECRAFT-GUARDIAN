export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;

export function now(): Date {
  return new Date();
}

export function addMs(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

export function isPast(date: Date | null | undefined, reference: Date = new Date()): boolean {
  return !!date && date.getTime() < reference.getTime();
}

export function isFuture(date: Date | null | undefined, reference: Date = new Date()): boolean {
  return !!date && date.getTime() > reference.getTime();
}

export function startOfUtcHour(date: Date): Date {
  const d = new Date(date);
  d.setUTCMinutes(0, 0, 0);
  return d;
}

export function startOfUtcDay(date: Date): Date {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** ISO week start (Monday 00:00 UTC). */
export function startOfUtcWeek(date: Date): Date {
  const d = startOfUtcDay(date);
  const day = d.getUTCDay(); // 0 = Sunday
  const diff = day === 0 ? 6 : day - 1;
  d.setUTCDate(d.getUTCDate() - diff);
  return d;
}

export function startOfUtcMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

const DURATION_REGEX = /^(\d{1,9})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i;

/** Parses "30s", "5m", "2h", "7d", "1w" into milliseconds. Returns null if invalid. */
export function parseDuration(input: string): number | null {
  const match = DURATION_REGEX.exec(input.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  if (unit.startsWith("s")) return amount * SECOND_MS;
  if (unit.startsWith("m")) return amount * MINUTE_MS;
  if (unit.startsWith("h")) return amount * HOUR_MS;
  if (unit.startsWith("d")) return amount * DAY_MS;
  if (unit.startsWith("w")) return amount * WEEK_MS;
  return null;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < SECOND_MS) return `${Math.round(ms)}ms`;
  const units: [number, string][] = [
    [DAY_MS, "d"],
    [HOUR_MS, "h"],
    [MINUTE_MS, "m"],
    [SECOND_MS, "s"],
  ];
  let remaining = Math.floor(ms);
  const parts: string[] = [];
  for (const [size, label] of units) {
    if (remaining >= size) {
      const value = Math.floor(remaining / size);
      remaining -= value * size;
      parts.push(`${value}${label}`);
    }
    if (parts.length === 2) break;
  }
  return parts.length > 0 ? parts.join(" ") : "0s";
}

/** Discord dynamic timestamp markup, e.g. `<t:1700000000:R>`. */
export function discordTimestamp(date: Date, style: "t" | "T" | "d" | "D" | "f" | "F" | "R" = "f"): string {
  return `<t:${Math.floor(date.getTime() / 1000)}:${style}>`;
}

export function toIso(date: Date | number | string): string {
  return new Date(date).toISOString();
}
