import {
  ensureTenant,
  getActiveSubscription,
  getPlanByCode,
  getTenantByGuildId,
  getTenantMember,
  recordInstallation,
  runWithTenant,
  startSubscription,
  upsertTenantMember,
  writeTenantAuditLog,
  type Database,
  type TenantRow,
} from "@guardian/database";
import type { DiscordGateway, Logger } from "@guardian/shared";
import { createBotContext, type BotContext } from "./context.js";
import { createEventHandlers, type EventHandlers } from "./events.js";
import { CommandRouter } from "./router.js";
import type { MinecraftServerRow } from "@guardian/database";
import type { PingResult } from "@guardian/minecraft";

export interface BotRuntimeOptions {
  db: Database;
  discord: DiscordGateway;
  logger: Logger;
  ownerDiscordId: string;
  publicBaseUrl: string;
  expectedHostname: string;
  botUserId: string;
  messageContentIntent: boolean;
  ping?: (server: MinecraftServerRow) => Promise<PingResult>;
}

export interface TenantRuntime {
  tenant: TenantRow;
  ctx: BotContext;
  handlers: EventHandlers;
  router: CommandRouter;
}

/**
 * One bot process serves every Discord server it is installed in.
 *
 * Each guild gets its own BotContext (settings cache, security config, raid
 * detector) and every event runs inside that tenant's database scope. A guild
 * without a tenant record is provisioned from Discord's own guild object, never
 * from a browser-supplied id.
 */
export class BotRuntime {
  private readonly contexts = new Map<string, TenantRuntime>();

  readonly logger: Logger;

  constructor(private readonly options: BotRuntimeOptions) {
    this.logger = options.logger;
  }

  async contextFor(guildId: string): Promise<TenantRuntime | null> {
    const cached = this.contexts.get(guildId);
    const tenant = await getTenantByGuildId(this.options.db, guildId);
    if (!tenant || tenant.status !== "active") {
      this.contexts.delete(guildId);
      return null;
    }
    if (cached && cached.tenant.id === tenant.id) {
      cached.tenant = tenant;
      return cached;
    }

    // Built inside the tenant scope: loading settings and security config is
    // tenant-scoped work.
    const ctx = await runWithTenant(
      { tenantId: tenant.id, guildId, actor: { id: "service:bot", type: "service", purpose: "bot" } },
      () =>
        createBotContext({
          db: this.options.db,
          discord: this.options.discord,
          logger: this.options.logger,
          guildId,
          ownerDiscordId: this.options.ownerDiscordId,
          publicBaseUrl: this.options.publicBaseUrl,
          expectedHostname: this.options.expectedHostname,
          // The bot never validates a CAPTCHA; that happens on the dashboard.
          turnstileSecretKey: "",
          botUserId: this.options.botUserId,
          messageContentIntent: this.options.messageContentIntent,
          ping: this.options.ping,
        }),
    );
    const runtime: TenantRuntime = {
      tenant,
      ctx,
      handlers: createEventHandlers(ctx),
      router: new CommandRouter(ctx),
    };
    this.contexts.set(guildId, runtime);
    return runtime;
  }

  /** Runs `fn` inside the guild's tenant scope. Unknown guilds are ignored. */
  async handle(guildId: string, fn: (runtime: TenantRuntime) => Promise<void>): Promise<boolean> {
    const runtime = await this.contextFor(guildId);
    if (!runtime) {
      this.options.logger.warn({ guildId }, "ignoring event for a server without an active tenant");
      return false;
    }
    await runWithTenant(
      { tenantId: runtime.tenant.id, guildId, actor: { id: "service:bot", type: "service", purpose: "bot" } },
      () => fn(runtime),
    );
    return true;
  }

  /** Called on GuildCreate: registers the server and its owner. */
  async provision(input: {
    guildId: string;
    name: string;
    iconUrl: string | null;
    ownerId: string | null;
    memberCount: number | null;
  }): Promise<TenantRow> {
    const { tenant } = await ensureTenant(this.options.db, {
      guildId: input.guildId,
      name: input.name,
      iconUrl: input.iconUrl,
      guildOwnerDiscordId: input.ownerId,
      botInstalled: true,
      createdBy: "system:bot",
      status: "active",
    });
    const updated =
      (await recordInstallation(this.options.db, tenant.id, {
        installed: true,
        name: input.name,
        iconUrl: input.iconUrl,
      })) ?? tenant;

    if (input.ownerId) {
      const existing = await getTenantMember(this.options.db, updated.id, input.ownerId);
      if (!existing) {
        await upsertTenantMember(this.options.db, {
          tenantId: updated.id,
          discordId: input.ownerId,
          role: "TENANT_OWNER",
          source: "discord_permission",
          grantedBy: "discord",
          reason: "Discord guild ownership",
          verified: true,
        });
      }
    }
    if (!(await getActiveSubscription(this.options.db, updated.id))) {
      const free = await getPlanByCode(this.options.db, "free");
      if (free) {
        await startSubscription(this.options.db, {
          tenantId: updated.id,
          planId: free.id,
          source: "default",
          createdBy: "system:bot",
        });
      }
    }
    await writeTenantAuditLog(this.options.db, {
      tenantId: updated.id,
      actorId: "system:bot",
      actorType: "system",
      action: "tenant.bot_joined",
      targetType: "tenant",
      targetId: updated.id,
      result: "success",
      metadata: { guildId: input.guildId, memberCount: input.memberCount },
    });
    this.contexts.delete(input.guildId);
    return updated;
  }

  /** Called on GuildDelete: the bot was removed or the guild was deleted. */
  async recordRemoval(guildId: string): Promise<void> {
    const tenant = await getTenantByGuildId(this.options.db, guildId);
    if (!tenant) return;
    await recordInstallation(this.options.db, tenant.id, { installed: false });
    await writeTenantAuditLog(this.options.db, {
      tenantId: tenant.id,
      actorId: "system:bot",
      actorType: "system",
      action: "tenant.bot_removed",
      targetType: "tenant",
      targetId: tenant.id,
      result: "success",
      metadata: { guildId },
    });
    this.contexts.delete(guildId);
  }

  /** Refreshes every cached context's security configuration. */
  async refreshAll(): Promise<void> {
    for (const [guildId, runtime] of this.contexts) {
      await runWithTenant(
        {
          tenantId: runtime.tenant.id,
          guildId,
          actor: { id: "service:bot", type: "service", purpose: "bot" },
        },
        () => runtime.ctx.refreshConfig(),
      ).catch((error: unknown) =>
        this.options.logger.warn({ err: error, guildId }, "tenant config refresh failed"),
      );
    }
  }
}
