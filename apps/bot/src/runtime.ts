import {
  bootstrapTenant,
  discoverBotTenant,
  recordBotRemoval,
  runWithTenant,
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
  /** Optional direct bot-login connection for unscoped tenant catalog capabilities. */
  catalogDb?: Database;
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
  tenant: Pick<TenantRow, "id" | "guildId" | "status">;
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
    const tenant = await discoverBotTenant(this.options.catalogDb ?? this.options.db, guildId);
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

  /** Called on GuildCreate. The database capability atomically bootstraps tenant ownership. */
  async provision(input: {
    guildId: string;
    name: string;
    iconUrl: string | null;
    ownerId: string | null;
    memberCount: number | null;
  }): Promise<Pick<TenantRow, "id" | "guildId" | "status">> {
    if (!input.ownerId) throw new Error("Discord did not provide a guild owner for tenant bootstrap");
    const { tenantId } = await bootstrapTenant(this.options.catalogDb ?? this.options.db, {
      guildId: input.guildId,
      name: input.name,
      iconUrl: input.iconUrl,
      guildOwnerDiscordId: input.ownerId,
      actorId: "system:bot",
      sessionId: null,
      botPermissions: null,
    });
    this.contexts.delete(input.guildId);
    const tenant = await discoverBotTenant(this.options.catalogDb ?? this.options.db, input.guildId);
    if (!tenant || tenant.id !== tenantId) {
      throw new Error("Bootstrapped tenant could not be resolved by the bot catalog capability");
    }
    this.options.logger.info(
      { tenantId, guildId: input.guildId, memberCount: input.memberCount },
      "tenant provisioned from Discord gateway event",
    );
    return tenant;
  }

  /** Called on GuildDelete: records removal without needing an active tenant assertion. */
  async recordRemoval(guildId: string): Promise<void> {
    await recordBotRemoval(this.options.catalogDb ?? this.options.db, guildId);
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
