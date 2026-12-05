import {
  DISCORD_API_BASE,
  DISCORD_OAUTH_AUTHORIZE_URL,
  DISCORD_OAUTH_REVOKE_URL,
  DISCORD_OAUTH_SCOPES,
  DISCORD_OAUTH_TOKEN_URL,
} from "@guardian/config";
import { ExternalServiceError, ValidationError, isSnowflake } from "@guardian/shared";

export interface OAuthTokenResponse {
  accessToken: string;
  refreshToken: string | null;
  /** Lifetime in seconds. */
  expiresIn: number;
  scope: string;
  tokenType: string;
}

export interface OAuthUser {
  id: string;
  username: string;
  globalName: string | null;
  avatarUrl: string | null;
}

export interface OAuthGuild {
  id: string;
  name: string;
  iconUrl: string | null;
  /** True when the user owns the guild. */
  owner: boolean;
  /** Permission bitfield the user has in the guild, as a string. */
  permissions: string;
}

export interface OAuthGuildMember {
  roleIds: string[];
  nick: string | null;
  joinedAt: string | null;
  pending: boolean;
}

export interface DiscordOAuthClientOptions {
  clientId: string;
  clientSecret: string;
  /** Exact redirect URI registered in the Discord Developer Portal. */
  redirectUri: string;
  /** Injectable for tests. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface RawOAuthUser {
  id: string;
  username: string;
  global_name?: string | null;
  avatar?: string | null;
}

interface RawOAuthGuild {
  id: string;
  name: string;
  icon?: string | null;
  owner?: boolean;
  permissions?: string;
}

interface RawOAuthMember {
  roles?: string[];
  nick?: string | null;
  joined_at?: string | null;
  pending?: boolean;
}

/**
 * Minimal Discord OAuth2 client for the Authorization Code grant.
 *
 * Only the `identify` and `guilds.members.read` scopes are requested. The
 * access token is used to read the user and the guild member once and is then
 * discarded by the caller; it is never persisted.
 */
export class DiscordOAuthClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DiscordOAuthClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  getAuthorizationUrl(state: string): string {
    if (!state || state.length < 16) throw new ValidationError("OAuth state must be at least 16 characters");
    const url = new URL(DISCORD_OAUTH_AUTHORIZE_URL);
    url.searchParams.set("client_id", this.options.clientId);
    url.searchParams.set("redirect_uri", this.options.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", DISCORD_OAUTH_SCOPES.join(" "));
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeCode(code: string): Promise<OAuthTokenResponse> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.options.redirectUri,
    });
    const json = await this.request<{
      access_token: string;
      refresh_token?: string;
      expires_in: number;
      scope: string;
      token_type: string;
    }>(DISCORD_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Authorization: this.basicAuth(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    });
    return {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      expiresIn: json.expires_in,
      scope: json.scope,
      tokenType: json.token_type,
    };
  }

  async getCurrentUser(accessToken: string): Promise<OAuthUser> {
    const raw = await this.request<RawOAuthUser>(`${DISCORD_API_BASE}/users/@me`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!isSnowflake(raw.id)) {
      throw new ExternalServiceError("Discord returned a user without a valid snowflake ID");
    }
    return {
      id: raw.id,
      username: raw.username,
      globalName: raw.global_name ?? null,
      avatarUrl: raw.avatar
        ? `https://cdn.discordapp.com/avatars/${raw.id}/${raw.avatar}.png?size=128`
        : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(raw.id) >> 22n) % 6n)}.png`,
    };
  }

  /**
   * Guilds the user is a member of, with their permission bitfield.
   * Requires the `guilds` scope (requested during login only).
   */
  async getCurrentUserGuilds(accessToken: string): Promise<OAuthGuild[]> {
    const raw = await this.request<RawOAuthGuild[]>(`${DISCORD_API_BASE}/users/@me/guilds`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!Array.isArray(raw)) throw new ExternalServiceError("Discord returned an invalid guild list");
    return raw
      .filter((guild) => isSnowflake(guild?.id))
      .map((guild) => ({
        id: guild.id,
        name: guild.name,
        iconUrl: guild.icon
          ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=64`
          : null,
        owner: guild.owner === true,
        permissions: typeof guild.permissions === "string" ? guild.permissions : "0",
      }));
  }

  /** Returns null when the user is not a member of the guild. */
  async getCurrentGuildMember(accessToken: string, guildId: string): Promise<OAuthGuildMember | null> {
    const response = await this.fetchImpl(`${DISCORD_API_BASE}/users/@me/guilds/${guildId}/member`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new ExternalServiceError(`Discord guild member lookup failed with status ${response.status}`);
    }
    const raw = (await response.json()) as RawOAuthMember;
    return {
      roleIds: raw.roles ?? [],
      nick: raw.nick ?? null,
      joinedAt: raw.joined_at ?? null,
      pending: raw.pending ?? false,
    };
  }

  async revokeToken(token: string): Promise<void> {
    const body = new URLSearchParams({ token, token_type_hint: "access_token" });
    let response: Response;
    try {
      response = await this.fetchImpl(DISCORD_OAUTH_REVOKE_URL, {
        method: "POST",
        headers: {
          Authorization: this.basicAuth(),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      // Do not preserve the original error: fetch implementations can include
      // request details. Callers log a safe diagnostic and continue cleanup.
      throw new ExternalServiceError("Discord token revocation was unreachable");
    }
    if (!response.ok) throw new ExternalServiceError(`Discord token revocation failed with status ${response.status}`);
  }

  private basicAuth(): string {
    const credentials = `${this.options.clientId}:${this.options.clientSecret}`;
    return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
  }

  private async request<T>(url: string, init: RequestInit): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new ExternalServiceError("Discord OAuth2 endpoint is unreachable", { cause: error });
    }
    if (!response.ok) {
      // The response body may describe the client secret or token; it is not
      // propagated to callers.
      throw new ExternalServiceError(`Discord OAuth2 request failed with status ${response.status}`);
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new ExternalServiceError("Discord OAuth2 response was not valid JSON", { cause: error });
    }
  }
}
