import { describe, expect, it } from "vitest";
import { CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from "@guardian/config";
import { ForbiddenError, RateLimitError, SlidingWindowRateLimiter } from "@guardian/shared";
import {
  assertSameOrigin,
  authRateLimiters,
  enforceRateLimit,
  getClientIp,
  readCookie,
  readCsrfHeader,
  readSessionCookie,
} from "../../apps/dashboard/src/server/request.js";

function request(headers: Record<string, string>): { headers: Headers } {
  return { headers: new Headers(headers) };
}

describe("cookies", () => {
  it("reads a named cookie", () => {
    const header = `theme=dark; ${SESSION_COOKIE_NAME}=abc123; other=1`;
    expect(readCookie(header, SESSION_COOKIE_NAME)).toBe("abc123");
    expect(readCookie("a=1;b=2", "b")).toBe("2");
    expect(readCookie(" spaced = value ", "spaced")).toBe("value");
    expect(readCookie("a=1", "missing")).toBeNull();
    expect(readCookie(null, "a")).toBeNull();
    expect(readCookie(undefined, "a")).toBeNull();
    expect(readCookie("", "a")).toBeNull();
  });

  it("decodes percent-encoded values and tolerates malformed ones", () => {
    expect(readCookie("token=a%20b", "token")).toBe("a b");
    expect(readCookie("token=%E0%A4%A", "token")).toBe("%E0%A4%A");
  });

  it("reads the session cookie and CSRF header from a request", () => {
    const req = request({ cookie: `${SESSION_COOKIE_NAME}=token-value`, [CSRF_HEADER_NAME]: "csrf-value" });
    expect(readSessionCookie(req)).toBe("token-value");
    expect(readCsrfHeader(req)).toBe("csrf-value");
    expect(readSessionCookie(request({}))).toBeNull();
    expect(readCsrfHeader(request({}))).toBeNull();
  });
});

describe("assertSameOrigin", () => {
  const appUrl = "https://guardian.example.com";

  it("accepts the exact application origin", () => {
    expect(() => assertSameOrigin(request({ origin: appUrl }), appUrl)).not.toThrow();
  });

  it("rejects other origins, missing origins and lookalikes", () => {
    expect(() => assertSameOrigin(request({ origin: "https://evil.example.com" }), appUrl)).toThrow(ForbiddenError);
    expect(() => assertSameOrigin(request({ origin: "http://guardian.example.com" }), appUrl)).toThrow(ForbiddenError);
    expect(() => assertSameOrigin(request({ origin: "https://guardian.example.com.evil.test" }), appUrl)).toThrow(ForbiddenError);
    expect(() => assertSameOrigin(request({ origin: "null" }), appUrl)).toThrow(ForbiddenError);
    expect(() => assertSameOrigin(request({}), appUrl)).toThrow(ForbiddenError);
  });
});

describe("getClientIp", () => {
  it("takes the address that the trusted proxies did not set", () => {
    const req = request({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 3.3.3.3" });
    expect(getClientIp(req, 1)).toBe("3.3.3.3");
    expect(getClientIp(req, 2)).toBe("2.2.2.2");
    expect(getClientIp(req, 3)).toBe("1.1.1.1");
    expect(getClientIp(req, 4)).toBeNull();
  });

  it("ignores the header when no proxy is trusted", () => {
    const req = request({ "x-forwarded-for": "1.1.1.1" });
    expect(getClientIp(req, 0)).toBeNull();
    expect(getClientIp(request({}), 1)).toBeNull();
  });
});

describe("rate limiting", () => {
  it("throws once the window is exhausted", () => {
    const limiter = new SlidingWindowRateLimiter(60_000, 2);
    enforceRateLimit(limiter, "203.0.113.1");
    enforceRateLimit(limiter, "203.0.113.1");
    expect(() => enforceRateLimit(limiter, "203.0.113.1")).toThrow(RateLimitError);
    // A different key has its own budget.
    enforceRateLimit(limiter, "203.0.113.2");
  });

  it("ships limiters for the auth endpoints", () => {
    expect(authRateLimiters.login.consume("key").limit).toBe(10);
    expect(authRateLimiters.callback.consume("key").limit).toBe(20);
  });
});
