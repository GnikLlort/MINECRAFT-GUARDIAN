import { describe, expect, it } from "vitest";
import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  VERIFY_COOKIE_NAME,
  loadBotConfig,
  loadDashboardConfig,
  loadWorkerConfig,
} from "@guardian/config";
import { AppError } from "@guardian/shared";
import {
  clearCookie,
  csrfCookie,
  guard,
  isResponse,
  json,
  parseUuid,
  queryInt,
  queryString,
  readJson,
  redirect,
  serializeCookie,
  sessionCookie,
  uuidParam,
  withCookies,
} from "../../apps/dashboard/src/server/http.js";
import {
  CSRF_COOKIE_NAME as CLIENT_CSRF_COOKIE,
  CSRF_HEADER_NAME as CLIENT_CSRF_HEADER,
  readCookie,
} from "../../apps/dashboard/src/lib/csrf.js";
import {
  formatBytes,
  formatDate,
  formatDuration,
  formatNumber,
  formatPercent,
  shortId,
} from "../../apps/dashboard/src/lib/format.js";

describe("cookie serialisation", () => {
  it("writes HttpOnly, SameSite=Lax and Path by default", () => {
    expect(serializeCookie("a", "b")).toBe("a=b; Path=/; HttpOnly; SameSite=Lax");
  });

  it("adds Secure and Max-Age only when asked", () => {
    expect(serializeCookie("a", "b", { secure: true, maxAgeSeconds: 60.9 })).toBe(
      "a=b; Path=/; Max-Age=60; HttpOnly; SameSite=Lax; Secure",
    );
    expect(serializeCookie("a", "b")).not.toContain("Secure");
    expect(serializeCookie("a", "b")).not.toContain("Max-Age");
  });

  it("percent-encodes the value", () => {
    expect(serializeCookie("a", "x y/z=")).toBe("a=x%20y%2Fz%3D; Path=/; HttpOnly; SameSite=Lax");
  });

  it("builds the session cookie as HttpOnly and the CSRF cookie as readable", () => {
    const session = sessionCookie("token", 3600, true);
    expect(session).toContain(`${SESSION_COOKIE_NAME}=token`);
    expect(session).toContain("HttpOnly");
    expect(session).toContain("Secure");
    expect(session).toContain("Max-Age=3600");

    const csrf = csrfCookie("csrf", 3600, false);
    expect(csrf).toContain(`${CSRF_COOKIE_NAME}=csrf`);
    expect(csrf).not.toContain("HttpOnly");
    expect(csrf).not.toContain("Secure");
  });

  it("clears a cookie with Max-Age=0", () => {
    expect(clearCookie(SESSION_COOKIE_NAME, true)).toBe(
      `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`,
    );
  });
});

describe("route guards", () => {
  it("allows authenticated tenant-optional routes without a role in the selected tenant", async () => {
    const session = {
      session: { discordId: "100000000000000001" },
      tenant: { id: "tenant-id", status: "active" },
      permissions: [],
    };
    const deps = {
      services: { config: { ownerDiscordId: "900000000000000001" } },
      session,
    } as never;

    const optional = await guard(new Request("https://guardian.test/api/install/start"), deps, {
      tenantOptional: true,
    });
    expect(isResponse(optional)).toBe(false);

    const tenantRoute = await guard(new Request("https://guardian.test/api/private"), deps);
    expect(isResponse(tenantRoute)).toBe(true);
    if (isResponse(tenantRoute)) expect(tenantRoute.status).toBe(403);
  });
});

describe("responses", () => {
  it("sends JSON with no-store and anti-framing headers", async () => {
    const response = json({ ok: true }, { status: 201 });
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("redirects with 303 by default and never leaks a referrer", () => {
    const response = redirect("/login?error=forbidden");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login?error=forbidden");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("appends every cookie as its own Set-Cookie header", () => {
    const response = withCookies(json({}), ["a=1", "b=2"]);
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });
});

describe("request parsing", () => {
  const schema = { parse: (value: unknown) => value } as never;

  it("rejects a body that is not JSON", async () => {
    await expect(
      readJson(new Request("https://x.test/", { method: "POST", body: "not json" }), schema),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("reports schema issues as an exposed validation error", async () => {
    const strict = {
      safeParse: () => ({ success: false, error: { issues: [{ path: ["a"], message: "bad" }] } }),
    } as never;
    const request = new Request("https://x.test/", { method: "POST", body: "{}" });
    await expect(readJson(request, strict)).rejects.toMatchObject({ code: "VALIDATION", expose: true });
  });

  it("clamps and validates integer query parameters", () => {
    const url = new URL("https://x.test/?page=3&bad=0&nope=abc");
    expect(queryInt(url, "page", 1, 1, 10)).toBe(3);
    expect(queryInt(url, "missing", 7, 1, 10)).toBe(7);
    expect(() => queryInt(url, "bad", 1, 1, 10)).toThrow(AppError);
    expect(() => queryInt(url, "nope", 1, 1, 10)).toThrow(AppError);
  });

  it("trims string query parameters and treats blanks as absent", () => {
    const url = new URL("https://x.test/?a=%20x%20&b=&c=abcdef");
    expect(queryString(url, "a")).toBe("x");
    expect(queryString(url, "b")).toBeUndefined();
    expect(queryString(url, "missing")).toBeUndefined();
    expect(queryString(url, "c", 3)).toBe("abc");
  });

  it("validates UUID path parameters", () => {
    expect(() => uuidParam.parse("not-a-uuid")).toThrow();
    expect(uuidParam.parse("6f1e3a4c-1c2b-4c3d-8e5f-6a7b8c9d0e1f")).toBe(
      "6f1e3a4c-1c2b-4c3d-8e5f-6a7b8c9d0e1f",
    );
  });

  it("reports a bad path ID as an exposed validation error", () => {
    expect(() => parseUuid("not-a-uuid")).toThrow(AppError);
    try {
      parseUuid("../../etc/passwd");
      throw new Error("expected a validation error");
    } catch (error) {
      expect(error).toMatchObject({ code: "VALIDATION", expose: true, statusCode: 400 });
    }
  });
});

describe("browser constants", () => {
  it("mirror the server-side cookie and header names", () => {
    expect(CLIENT_CSRF_COOKIE).toBe(CSRF_COOKIE_NAME);
    expect(CLIENT_CSRF_HEADER).toBe(CSRF_HEADER_NAME);
    expect(VERIFY_COOKIE_NAME).toBe("mg_verify");
  });

  it("reads and decodes a cookie from document.cookie", () => {
    expect(readCookie("a=1; mg_csrf=tok%3Den; b=2", "mg_csrf")).toBe("tok=en");
    expect(readCookie("a=1", "mg_csrf")).toBeNull();
    expect(readCookie("", "mg_csrf")).toBeNull();
  });
});

describe("formatting", () => {
  it("formats dates in UTC and renders an em dash for missing values", () => {
    expect(formatDate("2026-12-03T21:45:00.000Z")).toBe("3 Dec 2026, 21:45 UTC");
    expect(formatDate(null)).toBe("—");
    expect(formatDate("nonsense")).toBe("—");
  });

  it("formats numbers, percentages, bytes and durations", () => {
    expect(formatNumber(1234567)).toBe("1,234,567");
    expect(formatNumber(null)).toBe("—");
    expect(formatPercent(99.95)).toBe("100.0%");
    expect(formatPercent(null)).toBe("—");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MiB");
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(600)).toBe("10m");
    expect(formatDuration(5400)).toBe("1.5h");
    expect(formatDuration(172800)).toBe("2.0d");
    expect(shortId("6f1e3a4c-1c2b")).toBe("6f1e3a4c…");
    expect(shortId(null)).toBe("—");
  });
});

describe("loadDashboardConfig", () => {
  const base = {
    NODE_ENV: "production",
    APP_URL: "https://guardian.example.com",
    DATABASE_URL: "postgres://guardian:secret@localhost:5432/guardian",
    APP_DATABASE_URL: "postgres://guardian_app:secret@localhost:5432/guardian",
    AUTH_DATABASE_URL: "postgres://guardian_auth:secret@localhost:5432/guardian",
    BOT_DATABASE_URL: "postgres://guardian_bot:secret@localhost:5432/guardian",
    WORKER_DATABASE_URL: "postgres://guardian_worker:secret@localhost:5432/guardian",
    MIGRATION_DATABASE_URL: "postgres://guardian_migrator:secret@localhost:5432/guardian",
    TENANT_CONTEXT_SIGNING_KEY: Buffer.alloc(32, 9).toString("base64"),
    TENANT_CONTEXT_KEY_ID: "current",
    DISCORD_GUILD_ID: "900000000000000001",
    OWNER_DISCORD_ID: "100000000000000001",
    DISCORD_CLIENT_ID: "123456789012345678",
    DISCORD_CLIENT_SECRET: "client-secret-value-for-tests",
    DISCORD_TOKEN: "bot-token-that-is-long-enough-for-tests",
    BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SESSION_SECRET: "a-session-secret-that-is-long-enough-1",
    TURNSTILE_SITE_KEY: "0x4AAAAAAADnPIDROlWd_wc",
    TURNSTILE_SECRET_KEY: "0x4AAAAAAADnPIDROlWd_wcSecret",
  };

  it("loads the bot token and the backup settings", () => {
    const config = loadDashboardConfig({ ...base });
    expect(config.discordToken).toBe(base.DISCORD_TOKEN);
    expect(config.backupEncryptionKey).toHaveLength(32);
    expect(config.backupDir).toBe("/var/lib/minecraft-guardian/backups");
    expect(config.backupRetentionDays).toBe(30);
    expect(config.trustProxyHops).toBe(1);
    expect(config.isProduction).toBe(true);
  });

  it("refuses to start without a bot token", () => {
    const { DISCORD_TOKEN: _omitted, ...env } = base;
    expect(() => loadDashboardConfig(env)).toThrow(/DISCORD_TOKEN/);
  });

  it("refuses to start without a backup key", () => {
    const { BACKUP_ENCRYPTION_KEY: _omitted, ...env } = base;
    expect(() => loadDashboardConfig(env)).toThrow(/BACKUP_ENCRYPTION_KEY/);
  });

  it("requires a dedicated authentication database login in production", () => {
    const { AUTH_DATABASE_URL: _omitted, ...withoutAuthUrl } = base;
    expect(() => loadDashboardConfig(withoutAuthUrl)).toThrow(/AUTH_DATABASE_URL/);
    expect(() =>
      loadDashboardConfig({
        ...base,
        AUTH_DATABASE_URL: "postgres://guardian_app:secret@localhost:5432/guardian",
      }),
    ).toThrow(/directly as guardian_auth/);
  });

  it("requires each runtime service URL to use its restricted direct login", () => {
    expect(() =>
      loadBotConfig({ ...base, BOT_DATABASE_URL: "postgres://guardian_app:secret@localhost:5432/guardian" }),
    ).toThrow(/directly as guardian_bot/);
    expect(() =>
      loadWorkerConfig({
        ...base,
        WORKER_DATABASE_URL: "postgres://guardian_app:secret@localhost:5432/guardian",
      }),
    ).toThrow(/directly as guardian_worker/);
  });

  it("still refuses the development bypass in production", () => {
    expect(() => loadDashboardConfig({ ...base, AUTH_DEV_BYPASS: "true" })).toThrow(/AUTH_DEV_BYPASS/);
  });
});
