import { EconomyService, EngagementService, GiveawayService, TicketService } from "@guardian/community";
import { loadDashboardConfig, loadDotEnv, type DashboardConfig } from "@guardian/config";
import { SettingsRepository, createDatabase, currentGuildId, type DatabaseHandle } from "@guardian/database";
import { DiscordOAuthClient, DiscordRestGateway } from "@guardian/discord";
import { AnalyticsService } from "@guardian/analytics";
import { MinecraftMonitor } from "@guardian/minecraft";
import { AutomodService, ModerationService } from "@guardian/moderation";
import {
  ChannelDirectory,
  NotificationRouter,
  NotificationService,
  ServerSetupService,
} from "@guardian/notifications";
import { AuthorizationService, EntitlementService } from "@guardian/permissions";
import { LockdownService, SecurityConfigService, VerificationService } from "@guardian/security";
import { createLogger, type DiscordGateway, type Logger } from "@guardian/shared";
import { AuthService } from "./auth.js";
import { TenantInstallService } from "./install.js";

/** Everything a Route Handler or a Server Component may need. */
export interface Services {
  config: DashboardConfig;
  logger: Logger;
  database: DatabaseHandle;
  authDatabase: DatabaseHandle;
  discord: DiscordGateway;
  oauth: DiscordOAuthClient;
  auth: AuthService;
  authz: AuthorizationService;
  install: TenantInstallService;
  entitlements: EntitlementService;
  settings: SettingsRepository;
  notifications: NotificationService;
  /** Routes every notification to the channel configured for its category. */
  dispatcher: NotificationRouter;
  /** The guild's channels with the bot's permissions on each one. */
  channelDirectory: ChannelDirectory;
  /** The "Set Up My Discord Server" wizard. */
  serverSetup: ServerSetupService;
  security: SecurityConfigService;
  verification: VerificationService;
  lockdown: LockdownService;
  moderation: ModerationService;
  automod: AutomodService;
  monitor: MinecraftMonitor;
  tickets: TicketService;
  economy: EconomyService;
  engagement: EngagementService;
  giveaways: GiveawayService;
  analytics: AnalyticsService;
}

export interface ServicesOptions {
  config: DashboardConfig;
  logger?: Logger;
  /** Injected in tests. A handle is opened from `config.databaseUrl` otherwise. */
  database?: DatabaseHandle;
  /** Restricted identity-only database login, separate from tenant data access. */
  authDatabase?: DatabaseHandle;
  discord?: DiscordGateway;
  oauth?: DiscordOAuthClient;
  /** Bot user ID; automated moderation cases are attributed to it. */
  botUserId?: string;
  /** Injected in tests; the Turnstile siteverify call otherwise. */
  turnstileFetch?: typeof fetch;
}

/**
 * Wires the services. Every Discord action goes through the gateway port, so
 * the dashboard and the bot behave identically and tests can use a fake.
 */
export function createServices(options: ServicesOptions): Services {
  const { config } = options;
  const logger = options.logger ?? createLogger({ service: "dashboard", level: config.logLevel });
  const database =
    options.database ??
    createDatabase({
      connectionString: config.databaseUrl,
      max: 10,
      applicationName: "guardian-dashboard",
      ...(config.tenantContextSigningKey
        ? {
            tenantContextSecret: config.tenantContextSigningKey,
            tenantContextRole: "guardian_app" as const,
            tenantContextKeyId: config.tenantContextKeyId,
          }
        : {}),
    });
  const db = database.db;
  const authDatabase =
    options.authDatabase ??
    (options.database && config.isTest
      ? options.database
      : createDatabase({
          connectionString: config.authDatabaseUrl,
          max: 5,
          applicationName: "guardian-dashboard-auth",
        }));
  const authDb = authDatabase.db;
  // One gateway serves every tenant. It resolves the guild from the active
  // tenant scope at call time, falling back to DISCORD_GUILD_ID for a legacy
  // single-server installation.
  const discord =
    options.discord ??
    new DiscordRestGateway({
      token: config.discordToken,
      guildId: () => currentGuildId() ?? config.discordGuildId,
      logger,
    });
  const oauth =
    options.oauth ??
    new DiscordOAuthClient({
      clientId: config.discordClientId,
      clientSecret: config.discordClientSecret,
      redirectUri: `${config.appUrl}/api/auth/callback`,
    });
  const settings = new SettingsRepository(db);
  const authz = new AuthorizationService(db, config.ownerDiscordId);
  const entitlements = new EntitlementService(db);
  const install = new TenantInstallService({
    db,
    authDb,
    botToken: config.discordToken,
    clientId: config.discordClientId,
    logger,
    appUrl: config.appUrl,
  });
  const notifications = new NotificationService(db, discord, logger);
  const dispatcher = new NotificationRouter({ db, notifications, logger });
  const channelDirectory = new ChannelDirectory({ db, discord, logger });
  const serverSetup = new ServerSetupService({
    db,
    discord,
    logger,
    directory: channelDirectory,
    router: dispatcher,
  });
  const security = new SecurityConfigService(settings, db);
  const verification = new VerificationService({
    db,
    discord,
    settings,
    dispatcher,
    logger,
    ownerDiscordId: config.ownerDiscordId,
    isOwner: (discordId) => authz.isTenantOwner(discordId),
    publicBaseUrl: config.appUrl,
    turnstileSecretKey: config.turnstileSecretKey,
    expectedHostname: config.appHostname,
    fetchImpl: options.turnstileFetch,
  });
  const lockdown = new LockdownService(db, discord, logger, dispatcher);
  const moderation = new ModerationService({
    db,
    discord,
    settings,
    dispatcher,
    authz,
    logger,
    ownerDiscordId: config.ownerDiscordId,
    guildId: config.discordGuildId,
  });
  const automod = new AutomodService(
    db,
    discord,
    moderation,
    logger,
    (discordId) => authz.isTenantOwner(discordId),
    config.discordGuildId,
    async (discordId) => (await authz.getHighestRank(discordId)) > 0,
    options.botUserId ?? "",
  );
  const monitor = new MinecraftMonitor({ db, dispatcher, logger });
  const tickets = new TicketService({
    db,
    discord,
    settings,
    logger,
    guildId: config.discordGuildId,
    dispatcher,
  });
  const economy = new EconomyService({ db, discord, settings, logger, guildId: config.discordGuildId });
  const engagement = new EngagementService({
    db,
    discord,
    settings,
    logger,
    guildId: config.discordGuildId,
    dispatcher,
  });
  const giveaways = new GiveawayService({
    db,
    discord,
    settings,
    logger,
    guildId: config.discordGuildId,
    dispatcher,
  });
  const analytics = new AnalyticsService(db);
  const auth = new AuthService({
    db: authDb,
    oauth,
    authz: new AuthorizationService(authDb, config.ownerDiscordId, { logger, cacheTtlMs: 0 }),
    logger,
    guildId: config.discordGuildId,
    ownerDiscordId: config.ownerDiscordId,
    sessionTtlMs: config.sessionTtlHours * 3_600_000,
  });

  return {
    config,
    logger,
    database,
    authDatabase,
    discord,
    oauth,
    auth,
    authz,
    install,
    entitlements,
    settings,
    notifications,
    dispatcher,
    channelDirectory,
    serverSetup,
    security,
    verification,
    lockdown,
    moderation,
    automod,
    monitor,
    tickets,
    economy,
    engagement,
    giveaways,
    analytics,
  };
}

let singleton: Promise<Services> | null = null;

/** Process-wide services for the Next.js runtime. */
export function getServices(): Promise<Services> {
  if (!singleton) {
    singleton = (async () => {
      loadDotEnv();
      const services = createServices({ config: loadDashboardConfig() });
      return services;
    })().catch((error: unknown) => {
      // A failed start must not be cached: the next request retries.
      singleton = null;
      throw error;
    });
  }
  return singleton;
}
