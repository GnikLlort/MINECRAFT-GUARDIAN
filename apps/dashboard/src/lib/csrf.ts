/**
 * Cookie and header names the browser code needs. They mirror the constants
 * in `@guardian/config`, which cannot be imported here because it is a
 * server-only module; `tests/unit/dashboard-client.test.ts` keeps them in sync.
 */
export const CSRF_COOKIE_NAME = "mg_csrf";
export const CSRF_HEADER_NAME = "x-csrf-token";

export function readCookie(cookieHeader: string, name: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return part.slice(separator + 1).trim();
    }
  }
  return null;
}
