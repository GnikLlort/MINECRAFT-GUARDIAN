import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@guardian/config";
import { ForbiddenError, RateLimitError, SlidingWindowRateLimiter } from "@guardian/shared";

/**
 * Request helpers shared by the Route Handlers.
 *
 * These functions only read plain values (headers, cookies), so they can be
 * unit-tested without a Next.js runtime.
 */

export interface RequestLike {
  headers: Headers;
}

/** Reads one cookie from a `Cookie` header. */
export function readCookie(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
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

export function readSessionCookie(request: RequestLike): string | null {
  return readCookie(request.headers.get("cookie"), SESSION_COOKIE_NAME);
}

export function readCsrfHeader(request: RequestLike): string | null {
  return request.headers.get(CSRF_HEADER_NAME);
}

/**
 * Rejects cross-site mutations. A state-changing request must carry an
 * `Origin` header that exactly matches the configured application origin.
 */
export function assertSameOrigin(request: RequestLike, appUrl: string): void {
  const expected = new URL(appUrl).origin;
  const origin = request.headers.get("origin");
  if (!origin || origin !== expected) throw new ForbiddenError("Cross-origin request rejected");
}

/**
 * HTML form fallback for browsers that suppress the Origin header or send
 * Origin: null under a no-referrer policy. An explicit foreign Origin always
 * fails. Fetch Metadata is browser-controlled but is not authentication: the
 * caller must also verify the session-bound CSRF token from the form body.
 * Do not use this for the JSON/header mutation API.
 */
export function assertSameOriginForm(request: RequestLike, appUrl: string): void {
  const origin = request.headers.get("origin");
  if (origin === new URL(appUrl).origin) return;
  if ((origin === null || origin === "null") && request.headers.get("sec-fetch-site") === "same-origin") return;
  throw new ForbiddenError("Cross-origin request rejected");
}

/**
 * Best-effort client address for audit logs and rate limiting.
 *
 * `x-forwarded-for` is only read when the deployment is known to sit behind
 * that many trusted proxies; the address is taken `trustProxyHops` positions
 * from the right so a client-supplied prefix cannot spoof it.
 */
export function getClientIp(request: RequestLike, trustProxyHops: number): string | null {
  if (trustProxyHops <= 0) return null;
  const forwarded = request.headers.get("x-forwarded-for");
  if (!forwarded) return null;
  const parts = forwarded
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const index = parts.length - trustProxyHops;
  if (index < 0) return null;
  return parts[index] ?? null;
}

/** Applies a rate limit and throws `RateLimitError` when it is exceeded. */
export function enforceRateLimit(limiter: SlidingWindowRateLimiter, key: string): void {
  const result = limiter.consume(key);
  if (!result.allowed) {
    throw new RateLimitError(
      Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000)),
      "Too many requests",
    );
  }
}

/** Rate limiters for authenticated mutations, keyed by session and address. */
export const mutationRateLimiters = {
  /** Privileged platform changes are limited independently of tenant traffic. */
  platform: new SlidingWindowRateLimiter(60_000, 30),
  /** Saving or resetting notification routes: sixty per minute. */
  notifications: new SlidingWindowRateLimiter(60_000, 60),
  /** Test notifications: ten per minute, because each one posts to Discord. */
  notificationTest: new SlidingWindowRateLimiter(60_000, 10),
  /** Manual delivery retries: twenty per minute. */
  retry: new SlidingWindowRateLimiter(60_000, 20),
  /** Setup planning and drafts: thirty per minute. */
  setup: new SlidingWindowRateLimiter(60_000, 30),
  /** Applying a setup creates channels and roles on Discord: five per five minutes. */
  setupApply: new SlidingWindowRateLimiter(5 * 60_000, 5),
  /** Channel management: thirty per minute. */
  channels: new SlidingWindowRateLimiter(60_000, 30),
  /** Minecraft server changes and manual checks: sixty per minute. */
  minecraft: new SlidingWindowRateLimiter(60_000, 60),
};

/** Rate limiters for the public auth endpoints. */
export const authRateLimiters = {
  /** Login starts per address: ten per five minutes. */
  login: new SlidingWindowRateLimiter(5 * 60_000, 10),
  /** OAuth callbacks per address: twenty per five minutes. */
  callback: new SlidingWindowRateLimiter(5 * 60_000, 20),
};
