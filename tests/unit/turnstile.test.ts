import { describe, expect, it, vi } from "vitest";
import { TurnstileUnavailableError, verifyTurnstile } from "@guardian/security";

const SECRET = "0x4AAAAAAABkMYinukE8nzY";
const NOW = new Date("2026-12-03T12:00:00Z");

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function successBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    challenge_ts: new Date(NOW.getTime() - 5_000).toISOString(),
    hostname: "guardian.example.com",
    action: "discord_verification",
    cdata: "session-1",
    "error-codes": [],
    ...overrides,
  };
}

const base = {
  token: "token-value",
  idempotencyKey: "idem-1",
  expectedHostname: "guardian.example.com",
  expectedAction: "discord_verification",
  expectedCdata: "session-1",
  now: NOW,
};

describe("Turnstile server-side validation", () => {
  it("accepts a valid token bound to hostname, action and session", async () => {
    const fetchImpl = vi.fn(async () => response(successBody()));
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result.success).toBe(true);
    expect(result.reason).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends secret, token, idempotency key and remote IP as JSON", async () => {
    const fetchImpl = vi.fn(async () => response(successBody()));
    await verifyTurnstile({ ...base, remoteIp: "203.0.113.7" }, { secretKey: SECRET, fetchImpl });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init.method).toBe("POST");
    const body = JSON.parse(String(init.body)) as Record<string, string>;
    expect(body).toEqual({
      secret: SECRET,
      response: "token-value",
      idempotency_key: "idem-1",
      remoteip: "203.0.113.7",
    });
  });

  it("rejects a hostname mismatch", async () => {
    const fetchImpl = vi.fn(async () => response(successBody({ hostname: "evil.example.net" })));
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "hostname_mismatch" });
  });

  it("rejects an action mismatch", async () => {
    const fetchImpl = vi.fn(async () => response(successBody({ action: "login" })));
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "action_mismatch" });
  });

  it("rejects a session (cdata) mismatch", async () => {
    const fetchImpl = vi.fn(async () => response(successBody({ cdata: "session-2" })));
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "cdata_mismatch" });
  });

  it("rejects a stale challenge", async () => {
    const fetchImpl = vi.fn(async () =>
      response(successBody({ challenge_ts: new Date(NOW.getTime() - 301_000).toISOString() })),
    );
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "stale_challenge" });
  });

  it("rejects a challenge timestamp far in the future", async () => {
    const fetchImpl = vi.fn(async () =>
      response(successBody({ challenge_ts: new Date(NOW.getTime() + 10 * 60_000).toISOString() })),
    );
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "future_challenge" });
  });

  it("reports Cloudflare error codes for a rejected token", async () => {
    const fetchImpl = vi.fn(async () =>
      response({ success: false, "error-codes": ["timeout-or-duplicate"] }),
    );
    const result = await verifyTurnstile(base, { secretKey: SECRET, fetchImpl });
    expect(result).toMatchObject({ success: false, reason: "invalid", errorCodes: ["timeout-or-duplicate"] });
  });

  it("rejects a missing or oversized token without calling Cloudflare", async () => {
    const fetchImpl = vi.fn(async () => response(successBody()));
    expect((await verifyTurnstile({ ...base, token: "" }, { secretKey: SECRET, fetchImpl })).reason).toBe("missing_token");
    expect((await verifyTurnstile({ ...base, token: "x".repeat(2049) }, { secretKey: SECRET, fetchImpl })).reason).toBe("token_too_long");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("raises a distinct error when Cloudflare is unreachable", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(verifyTurnstile(base, { secretKey: SECRET, fetchImpl })).rejects.toBeInstanceOf(TurnstileUnavailableError);
  });

  it("raises a distinct error for a non-2xx response or invalid JSON", async () => {
    const serverError = vi.fn(async () => new Response("nope", { status: 502 }));
    await expect(verifyTurnstile(base, { secretKey: SECRET, fetchImpl: serverError })).rejects.toBeInstanceOf(
      TurnstileUnavailableError,
    );
    const badJson = vi.fn(async () => new Response("<html>", { status: 200 }));
    await expect(verifyTurnstile(base, { secretKey: SECRET, fetchImpl: badJson })).rejects.toBeInstanceOf(
      TurnstileUnavailableError,
    );
  });

  it("never includes the token or the secret in an error message", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("network down");
    });
    await verifyTurnstile({ ...base, token: "super-secret-token" }, { secretKey: SECRET, fetchImpl }).catch((error: Error) => {
      expect(error.message).not.toContain("super-secret-token");
      expect(error.message).not.toContain(SECRET);
    });
  });

  it("skips the hostname check only for Cloudflare test secrets", async () => {
    const fetchImpl = vi.fn(async () => response(successBody({ hostname: "localhost" })));
    const result = await verifyTurnstile(base, {
      secretKey: "1x0000000000000000000000000000000AA",
      fetchImpl,
    });
    expect(result.success).toBe(true);
  });

  it("requires a configured secret", async () => {
    await expect(verifyTurnstile(base, { secretKey: "" })).rejects.toThrow(/not configured/);
  });
});
