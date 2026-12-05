import { randomBytes } from "node:crypto";
import {
  DISCORD_API_BASE,
  OAUTH_STATE_TTL_MS,
  buildBotInstallUrl,
  DISCORD_BOT_REQUIRED_PERMISSIONS,
  DISCORD_PERMISSION_BITS,
} from "@guardian/config";
import {
  completeTenantOnboarding,
  consumeOAuthState,
  createOAuthState,
  ensureTenant,
  getActiveSubscription,
  getPlanByCode,
  getTenantByGuildId,
  getTenantMember,
  recordInstallation,
  startSubscription,
  upsertTenantMember,
  writeAuditLog,
  writeTenantAuditLog,
  type Database,
  type TenantRow,
} from "@guardian/database";
import { hashToken } from "./auth.js";
import { AppError, ForbiddenError, UnauthorizedError, type Logger } from "@guardian/shared";

const DISCORD_ADMINISTRATOR = 1n << 3n;

interface BotGuild {
  id: string;
  name: string;
  iconUrl: string | null;
  permissions: string;
}

export interface InstallResult {
  tenant: TenantRow;
  created: boolean;
  alreadyInstalled: boolean;
  missingPermissions: string[];
}

export interface TenantInstallServiceOptions {
  db: Database;
  botToken: string;
  clientId: string;
  logger: Logger;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  /** Public origin used to build the OAuth callback. */
  appUrl: string;
}

/**
 * The public "Add to Discord" flow.
 *
 * Steps: a signed-in user starts the flow, Discord shows its own consent screen
 * (which requires Manage Server), Discord redirects back with a single-use
 * `state`, and the bot token is used to prove the bot is really in that guild
 * and to read the guild owner. No guild id supplied by the browser is trusted:
 * the tenant is created from the bot's own view of the guild.
 */
export class TenantInstallService {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: TenantInstallServiceOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async begin(input: { discordUserId: string; guildId?: string | null }): Promise<{
    state: string;
    authorizationUrl: string;
    stateHash: string;
  }> {
    const state = randomBytes(32).toString("base64url");
    await createOAuthState(this.options.db, {
      stateHash: hashToken(state),
      purpose: "bot_install",
      redirectPath: "/servers",
      ipAddress: null,
      ttlMs: OAUTH_STATE_TTL_MS,
    });
    return {
      state,
      stateHash: hashToken(state),
      authorizationUrl: buildBotInstallUrl({
        clientId: this.options.clientId,
        guildId: input.guildId ?? null,
        state,
      }),
    };
  }

  private async botRequest<T>(path: string): Promise<T>;
  private async botRequest<T>(path: string, allowNotFound: true): Promise<T | null>;
  private async botRequest<T>(path: string, allowNotFound = false): Promise<T | null> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${DISCORD_API_BASE}${path}`, {
        headers: { Authorization: `Bot ${this.options.botToken}` },
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new AppError("EXTERNAL_SERVICE", "Discord is unreachable", { cause: error, expose: false });
    }
    if (response.status === 404 && allowNotFound) return null;
    if (!response.ok) {
      throw new AppError("EXTERNAL_SERVICE", `Discord returned ${response.status}`, { expose: false });
    }
    return (await response.json()) as T;
  }

  /** Guilds the bot is installed in, with the bot's permission bitfield. */
  async listBotGuilds(): Promise<BotGuild[]> {
    const raw =
      await this.botRequest<{ id: string; name: string; icon?: string | null; permissions?: string }[]>(
        "/users/@me/guilds",
      );
    return raw.map((guild) => ({
      id: guild.id,
      name: guild.name,
      iconUrl: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png?size=64` : null,
      permissions: guild.permissions ?? "0",
    }));
  }

  /** Re-validates one tenant against Discord. Used by the dashboard banner. */
  async refreshTenant(tenant: TenantRow): Promise<{
    installed: boolean;
    missingPermissions: string[];
    tenant: TenantRow | null;
  }> {
    // The bot's target guild is looked up directly. /users/@me/guilds is
    // an OAuth user endpoint and is not a reliable source of bot permissions.
    const rawGuild = await this.botRequest<{
      id: string; name: string; icon?: string | null; owner_id: string;
    }>(`/guilds/${tenant.guildId}`, true);
    if (!rawGuild) {
      const updated = await recordInstallation(this.options.db, tenant.id, { installed: false });
      return { installed: false, missingPermissions: [...DISCORD_BOT_REQUIRED_PERMISSIONS], tenant: updated };
    }
    if (rawGuild.id !== tenant.guildId || typeof rawGuild.name !== "string") {
      throw new AppError("EXTERNAL_SERVICE", "Discord returned an invalid guild", { expose: false });
    }
    const bot = await this.botRequest<{ id: string }>("/users/@me");
    if (!/^\d{17,20}$/.test(bot?.id ?? "")) {
      throw new AppError("EXTERNAL_SERVICE", "Discord returned invalid bot identity data", { expose: false });
    }
    const [member, roles] = await Promise.all([
      this.botRequest<{ user?: { id?: string }; roles: string[] }>(`/guilds/${tenant.guildId}/members/${bot.id}`),
      this.botRequest<{ id: string; permissions: string }[]>(`/guilds/${tenant.guildId}/roles`),
    ]);
    if (member?.user?.id !== bot.id ||
        !Array.isArray(member.roles) || !member.roles.every((role) => typeof role === "string") ||
        !Array.isArray(roles)) {
      throw new AppError("EXTERNAL_SERVICE", "Discord returned invalid bot membership data", { expose: false });
    }
    const assigned = new Set([tenant.guildId, ...member.roles]);
    const matching = roles.filter((role) => assigned.has(role.id));
    if ([...assigned].some((id) => !matching.some((role) => role.id === id))) {
      throw new AppError("EXTERNAL_SERVICE", "Discord returned incomplete guild roles", { expose: false });
    }
    let permissions = 0n;
    try {
      for (const role of matching) {
        if (typeof role.permissions !== "string" || !/^\d+$/.test(role.permissions)) throw new Error();
        permissions |= BigInt(role.permissions);
      }
    } catch {
      throw new AppError("EXTERNAL_SERVICE", "Discord returned invalid guild permissions", { expose: false });
    }
    if (rawGuild.owner_id === bot.id) permissions |= DISCORD_ADMINISTRATOR;
    const missing = this.missingPermissions(permissions.toString());
    const updated = await recordInstallation(this.options.db, tenant.id, {
      installed: true,
      name: rawGuild.name,
      iconUrl: rawGuild.icon ? `https://cdn.discordapp.com/icons/${rawGuild.id}/${rawGuild.icon}.png?size=64` : null,
      permissions: permissions.toString(),
    });
    return { installed: true, missingPermissions: missing, tenant: updated };
  }

  private missingPermissions(permissions: string): string[] {
    let granted: bigint;
    try {
      granted = BigInt(permissions);
    } catch {
      granted = 0n;
    }
    if ((granted & DISCORD_ADMINISTRATOR) === DISCORD_ADMINISTRATOR) return [];
    return DISCORD_BOT_REQUIRED_PERMISSIONS.filter(
      (name) => (granted & DISCORD_PERMISSION_BITS[name]) !== DISCORD_PERMISSION_BITS[name],
    );
  }

  /**
   * Finishes the install. `installerDiscordId` comes from the authenticated
   * session (never from the query string); `guildId` is verified against the
   * bot's guild list before anything is written.
   */
  async complete(input: {
    state: string;
    guildId: string;
    installerDiscordId: string;
    cookieStateHash: string | null;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<InstallResult> {
    if (typeof input.state !== "string" || input.state.length < 16) {
      throw new UnauthorizedError("Invalid install state");
    }
    if (!input.cookieStateHash || hashToken(input.state) !== input.cookieStateHash) {
      throw new ForbiddenError("The install request did not start in this browser");
    }
    const stateRow = await consumeOAuthState(this.options.db, hashToken(input.state));
    if (!stateRow || stateRow.purpose !== "bot_install") {
      throw new UnauthorizedError("Invalid or expired install state");
    }
    if (!/^\d{17,20}$/.test(input.guildId)) {
      throw new AppError("VALIDATION", "Discord did not return a valid server id", { expose: true });
    }

    const guilds = await this.listBotGuilds();
    const guild = guilds.find((entry) => entry.id === input.guildId);
    if (!guild) {
      throw new AppError(
        "NOT_FOUND",
        "Guardian is not installed in that server yet. Add the bot first, then finish setup.",
        { expose: true, details: { reason: "bot_not_installed" } },
      );
    }

    // `owner_id` is only available from the guild object, not the guild list.
    const rawGuild = await this.botRequest<{
      id: string;
      name?: string;
      icon?: string | null;
      owner_id?: string;
    }>(`/guilds/${input.guildId}`);
    const ownerId =
      typeof rawGuild.owner_id === "string" && /^\d{17,20}$/.test(rawGuild.owner_id)
        ? rawGuild.owner_id
        : null;
    const missing = this.missingPermissions(guild.permissions);

    const existing = await getTenantByGuildId(this.options.db, input.guildId);
    const { tenant, created } = await ensureTenant(this.options.db, {
      guildId: input.guildId,
      name: guild.name,
      iconUrl: guild.iconUrl,
      guildOwnerDiscordId: ownerId,
      botInstalled: true,
      createdBy: input.installerDiscordId,
      status: existing?.status === "suspended" ? "suspended" : "active",
    });
    const updated = await recordInstallation(this.options.db, tenant.id, {
      installed: true,
      name: guild.name,
      iconUrl: guild.iconUrl,
      permissions: guild.permissions,
    });
    const finalTenant = updated ?? tenant;

    if (ownerId) {
      const ownerMembership = await getTenantMember(this.options.db, finalTenant.id, ownerId);
      if (!ownerMembership) {
        await upsertTenantMember(this.options.db, {
          tenantId: finalTenant.id,
          discordId: ownerId,
          role: "TENANT_OWNER",
          source: "discord_permission",
          grantedBy: "discord",
          reason: "Discord guild ownership verified during install",
          verified: true,
        });
      }
    }
    if (input.installerDiscordId !== ownerId) {
      const installerMembership = await getTenantMember(
        this.options.db,
        finalTenant.id,
        input.installerDiscordId,
      );
      if (!installerMembership) {
        await upsertTenantMember(this.options.db, {
          tenantId: finalTenant.id,
          discordId: input.installerDiscordId,
          role: "TENANT_ADMIN",
          source: "discord_permission",
          grantedBy: "discord",
          reason: "Installed Guardian in this server",
          verified: true,
        });
      }
    }

    // Every tenant starts on a plan; the plan is chosen by the database, never
    // hardcoded in the install flow.
    if (!(await getActiveSubscription(this.options.db, finalTenant.id))) {
      const free = await getPlanByCode(this.options.db, "free");
      if (free) {
        await startSubscription(this.options.db, {
          tenantId: finalTenant.id,
          planId: free.id,
          status: "active",
          source: "default",
          createdBy: input.installerDiscordId,
        });
      }
    }

    await writeTenantAuditLog(this.options.db, {
      tenantId: finalTenant.id,
      actorId: input.installerDiscordId,
      actorType: "discord_user",
      action: created ? "tenant.created" : "tenant.bot_reinstalled",
      targetType: "tenant",
      targetId: finalTenant.id,
      result: "success",
      metadata: { guildId: finalTenant.guildId, missingPermissions: missing, alreadyInstalled: !created },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });
    await writeAuditLog(this.options.db, {
      actorId: input.installerDiscordId,
      actorType: "discord_user",
      action: "tenant.installed",
      targetType: "tenant",
      targetId: finalTenant.id,
      result: "success",
      metadata: { guildId: finalTenant.guildId, created, missingPermissions: missing },
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    }).catch((error: unknown) => this.options.logger.warn({ err: error }, "install audit failed"));

    return { tenant: finalTenant, created, alreadyInstalled: !created, missingPermissions: missing };
  }

  /** Marks onboarding complete. Called by the wizard when every step is done. */
  async completeOnboarding(tenantId: string, actorId: string): Promise<TenantRow | null> {
    const tenant = await completeTenantOnboarding(this.options.db, tenantId);
    await writeTenantAuditLog(this.options.db, {
      tenantId,
      actorId,
      actorType: "discord_user",
      action: "tenant.onboarding_completed",
      targetType: "tenant",
      targetId: tenantId,
      result: "success",
      metadata: {},
    });
    return tenant;
  }
}

/** Used by the install start route to keep the callback bound to this browser. */
export function newInstallStateHash(state: string): string {
  return hashToken(state);
}
