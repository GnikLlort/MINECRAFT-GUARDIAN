import { beforeEach, describe, expect, it } from "vitest";
import {
  DISCORD_API_BASE,
  DISCORD_OAUTH_AUTHORIZE_URL,
  DISCORD_OAUTH_REVOKE_URL,
  DISCORD_OAUTH_SCOPES,
  DISCORD_OAUTH_TOKEN_URL,
} from "@guardian/config";
import { DiscordOAuthClient } from "@guardian/discord";
import { ExternalServiceError, ValidationError } from "@guardian/shared";

const CLIENT_ID = "123456789012345678";
const CLIENT_SECRET = "s3cr3t-client-secret-value";
const REDIRECT = "https://guardian.example.com/api/auth/callback";
const USER_ID = "80351110224678912";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

let calls: Call[];
let handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function client(): DiscordOAuthClient {
  return new DiscordOAuthClient({
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT,
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      return handler(url, init);
    },
  });
}

beforeEach(() => {
  calls = [];
  handler = () => json({});
});

describe("getAuthorizationUrl", () => {
  it("builds the Discord authorize URL with the minimal scopes", () => {
    const url = new URL(client().getAuthorizationUrl("state-value-1234567890"));
    expect(`${url.origin}${url.pathname}`).toBe(DISCORD_OAUTH_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe(DISCORD_OAUTH_SCOPES.join(" "));
    expect(url.searchParams.get("scope")).toBe("identify guilds guilds.members.read");
    expect(url.searchParams.get("state")).toBe("state-value-1234567890");
  });

  it("rejects a short or missing state", () => {
    expect(() => client().getAuthorizationUrl("short")).toThrow(ValidationError);
    expect(() => client().getAuthorizationUrl("")).toThrow(ValidationError);
  });
});

describe("exchangeCode", () => {
  it("posts form-encoded credentials with basic auth", async () => {
    handler = () =>
      json({ access_token: "access", refresh_token: "refresh", expires_in: 604800, scope: "identify", token_type: "Bearer" });
    const token = await client().exchangeCode("auth-code");
    expect(token).toEqual({ accessToken: "access", refreshToken: "refresh", expiresIn: 604800, scope: "identify", tokenType: "Bearer" });

    const call = calls[0];
    expect(call?.url).toBe(DISCORD_OAUTH_TOKEN_URL);
    expect(call?.init?.method).toBe("POST");
    const headers = call?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`);
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const body = call?.init?.body as URLSearchParams;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code");
    expect(body.get("redirect_uri")).toBe(REDIRECT);
    // The secret is only in the Authorization header.
    expect(body.toString()).not.toContain(CLIENT_SECRET);
  });

  it("treats a missing refresh token as null", async () => {
    handler = () => json({ access_token: "access", expires_in: 60, scope: "identify", token_type: "Bearer" });
    expect((await client().exchangeCode("code")).refreshToken).toBeNull();
  });

  it("maps errors without leaking the secret or the code", async () => {
    handler = () => json({ error: "invalid_grant", error_description: `bad code auth-code for ${CLIENT_SECRET}` }, 400);
    await expect(client().exchangeCode("auth-code")).rejects.toBeInstanceOf(ExternalServiceError);
    const error = await client().exchangeCode("auth-code").catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("400");
    expect((error as Error).message).not.toContain(CLIENT_SECRET);
    expect((error as Error).message).not.toContain("auth-code");
  });

  it("maps network failures and invalid JSON", async () => {
    handler = () => {
      throw new TypeError("fetch failed");
    };
    await expect(client().exchangeCode("code")).rejects.toBeInstanceOf(ExternalServiceError);

    handler = () => new Response("<html>gateway error</html>", { status: 200 });
    await expect(client().exchangeCode("code")).rejects.toBeInstanceOf(ExternalServiceError);
  });
});

describe("getCurrentUser", () => {
  it("maps the user and builds the avatar URL", async () => {
    handler = () => json({ id: USER_ID, username: "guardian", global_name: "Guardian", avatar: "abc123" });
    const user = await client().getCurrentUser("access");
    expect(user).toEqual({
      id: USER_ID,
      username: "guardian",
      globalName: "Guardian",
      avatarUrl: `https://cdn.discordapp.com/avatars/${USER_ID}/abc123.png?size=128`,
    });
    expect(calls[0]?.url).toBe(`${DISCORD_API_BASE}/users/@me`);
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer access");
  });

  it("uses the default avatar when the user has none", async () => {
    handler = () => json({ id: USER_ID, username: "guardian" });
    const user = await client().getCurrentUser("access");
    const index = Number((BigInt(USER_ID) >> 22n) % 6n);
    expect(user.globalName).toBeNull();
    expect(user.avatarUrl).toBe(`https://cdn.discordapp.com/embed/avatars/${index}.png`);
  });

  it("rejects a user without a snowflake ID", async () => {
    handler = () => json({ id: "not-a-snowflake", username: "guardian" });
    await expect(client().getCurrentUser("access")).rejects.toBeInstanceOf(ExternalServiceError);
  });
});

describe("getCurrentGuildMember", () => {
  it("maps the guild member", async () => {
    handler = () => json({ roles: ["1", "2"], nick: "Nick", joined_at: "2026-01-01T00:00:00.000Z", pending: true });
    const member = await client().getCurrentGuildMember("access", "900000000000000001");
    expect(member).toEqual({ roleIds: ["1", "2"], nick: "Nick", joinedAt: "2026-01-01T00:00:00.000Z", pending: true });
    expect(calls[0]?.url).toBe(`${DISCORD_API_BASE}/users/@me/guilds/900000000000000001/member`);
  });

  it("returns null when the user is not in the guild", async () => {
    handler = () => json({ message: "Unknown Guild" }, 404);
    expect(await client().getCurrentGuildMember("access", "900000000000000001")).toBeNull();
  });

  it("fails on other statuses and defaults optional fields", async () => {
    handler = () => json({}, 500);
    await expect(client().getCurrentGuildMember("access", "900000000000000001")).rejects.toBeInstanceOf(ExternalServiceError);

    handler = () => json({});
    expect(await client().getCurrentGuildMember("access", "900000000000000001")).toEqual({
      roleIds: [],
      nick: null,
      joinedAt: null,
      pending: false,
    });
  });
});

describe("revokeToken", () => {
  it("posts the token and reports failures without exposing credentials", async () => {
    await client().revokeToken("access");
    expect(calls[0]?.url).toBe(DISCORD_OAUTH_REVOKE_URL);
    const body = calls[0]?.init?.body as URLSearchParams;
    expect(body.get("token")).toBe("access");
    expect(body.get("token_type_hint")).toBe("access_token");

    handler = () => {
      throw new TypeError("fetch failed");
    };
    await expect(client().revokeToken("access")).rejects.toThrow("Discord token revocation was unreachable");
    handler = () => json({ error: "access" }, 500);
    await expect(client().revokeToken("access")).rejects.toThrow("Discord token revocation failed with status 500");
  });
});
