/** Removes C0/C1 control characters (except newline and tab) and trims. */
export function stripControlChars(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export function truncate(input: string, maxLength: number, suffix = "…"): string {
  if (input.length <= maxLength) return input;
  if (maxLength <= suffix.length) return input.slice(0, maxLength);
  return input.slice(0, maxLength - suffix.length) + suffix;
}

/**
 * Normalises free-text input from users (reasons, names, descriptions):
 * strips control characters, collapses whitespace, trims and truncates.
 */
export function sanitizePlainText(input: string, maxLength: number): string {
  return truncate(stripControlChars(input).replace(/\s+/g, " ").trim(), maxLength);
}

/** Preserves newlines but strips control characters and truncates. */
export function sanitizeMultilineText(input: string, maxLength: number): string {
  const normalized = stripControlChars(input.replace(/\r\n?/g, "\n")).trim();
  return truncate(normalized, maxLength);
}

const MARKDOWN_SPECIALS = /[\\`*_{}[\]()#+\-.!|>~]/g;

/** Escapes Discord markdown so user-provided text renders literally. */
export function escapeMarkdown(input: string): string {
  return input.replace(MARKDOWN_SPECIALS, "\\$&");
}

/** Escapes text for safe inclusion in HTML (defence in depth against XSS). */
export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function slugify(input: string, maxLength = 48): string {
  return truncate(
    input
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, ""),
    maxLength,
    "",
  );
}

const SENSITIVE_KEY = /(token|secret|password|authorization|cookie|api[_-]?key|private[_-]?key|encryption[_-]?key|turnstile)/i;

/**
 * Deep-redacts sensitive values before they are written to audit logs or
 * structured logs. Keys matching `SENSITIVE_KEY` are replaced with
 * "[REDACTED]"; the returned value is a new structure.
 */
export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redactSecrets(item, depth + 1);
    }
    return out;
  }
  if (typeof value === "bigint") return value.toString();
  return value;
}
