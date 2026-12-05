import { EconomyService, EngagementService, GiveawayService, TicketService } from "@guardian/community";
import { SettingsRepository, type Database, type MinecraftServerRow } from "@guardian/database";
import { MinecraftMonitor } from "@guardian/minecraft";
import { AutomodService, ModerationService } from "@guardian/moderation";
import {
  NotificationRouter,
  NotificationService,
  type NotificationDispatcher,
} from "@guardian/notifications";
import { AuthorizationService, EntitlementService } from "@guardian/permissions";
import {
  LockdownService,
  MessageAnalyzer,
  RaidDetector,
  SecurityConfigService,
  VerificationService,
  type LockdownConfig,
  type RaidConfig,
  type SpamConfig,
} from "@guardian/security";
import type { DiscordGateway, Logger } from "@guardian/shared";
import type { PingResult } from "@guardian/minecraft";

/**
 * Every service the bot uses, wired once at startup.
 *
 * Discord actions always go through the `DiscordGateway` port, never through
 * discord.js directly, so the bot, the worker and the dashboard behave the
 * same way and the tests can replace Discord with a fake.
 */
export interface BotContext {
  db: Database;
  discord: DiscordGateway;
  logger: Logger;
  guildId: string;
  ownerDiscordId: string;
  /** Discord user ID of the bot account. */
  botUserId: string;
  /** True when the privileged message content intent is enabled. */
  messageContentIntent: boolean;

  authz: AuthorizationService;
  entitlements: EntitlementService;
  settings: SettingsRepository;
  notifications: NotificationService;
  /** Routes every notification to the channel configured for its category. */
  dispatcher: NotificationDispatcher;
  security: SecurityConfigService;
  verification: VerificationService;
  lockdown: LockdownService;
  raid: RaidDetector;
  analyzer: MessageAnalyzer;
  moderation: ModerationService;
  automod: AutomodService;
  monitor: MinecraftMonitor;
  tickets: TicketService;
  economy: EconomyService;
  engagement: EngagementService;
  giveaways: GiveawayService;

  /**
   * Security settings read at startup and refreshed on a timer. The raid
   * detector and the message analyser are in-memory state machines, so they
   * are updated in place instead of being recreated.
   */
  config: { raid: RaidConfig; spam: SpamConfig; lockdown: LockdownConfig };
  refreshConfig: () => Promise<void>;
}

export interface BotContextOptions {
  db: Database;
  discord: DiscordGateway;
  logger: Logger;
  guildId: string;
  ownerDiscordId: string;
  /** Public origin of the dashboard, used for verification links. */
  publicBaseUrl: string;
  /** Hostname Cloudflare Turnstile must report. */
  expectedHostname: string;
  turnstileSecretKey: string;
  botUserId: string;
  messageContentIntent: boolean;
  /** Injected in tests. */
  ping?: (server: MinecraftServerRow) => Promise<PingResult>;
}

export async function createBotContext(options: BotContextOptions): Promise<BotContext> {
  const { db, discord, logger, guildId, ownerDiscordId } = options;
  const settings = new SettingsRepository(db);
  const authz = new AuthorizationService(db, ownerDiscordId);
  const entitlements = new EntitlementService(db);
  const notifications = new NotificationService(db, discord, logger);
  const dispatcher = new NotificationRouter({ db, notifications, logger });
  const security = new SecurityConfigService(settings, db);
  const verification = new VerificationService({
    db,
    discord,
    settings,
    dispatcher,
    logger,
    ownerDiscordId,
    isOwner: (discordId) => authz.isTenantOwner(discordId),
    publicBaseUrl: options.publicBaseUrl,
    turnstileSecretKey: options.turnstileSecretKey,
    expectedHostname: options.expectedHostname,
  });
  const lockdown = new LockdownService(db, discord, logger, dispatcher);
  const moderation = new ModerationService({
    db,
    discord,
    settings,
    dispatcher,
    authz,
    logger,
    ownerDiscordId,
    guildId,
  });
  const automod = new AutomodService(
    db,
    discord,
    moderation,
    logger,
    (discordId) => authz.isTenantOwner(discordId),
    guildId,
    async (discordId) => (await authz.getHighestRank(discordId)) > 0,
    options.botUserId,
  );
  const monitor = new MinecraftMonitor({ db, dispatcher, logger, ping: options.ping });
  const tickets = new TicketService({ db, discord, settings, logger, guildId, dispatcher });
  const economy = new EconomyService({ db, discord, settings, logger, guildId });
  const engagement = new EngagementService({
    db,
    discord,
    settings,
    logger,
    guildId,
    dispatcher,
    // Level-up coins are paid after the XP transaction has committed.
    onReward: async (reward) => {
      await economy.credit({
        discordId: reward.discordId,
        amount: reward.amount,
        type: "reward",
        idempotencyKey: reward.idempotencyKey,
        createdBy: "system:levels",
        reason: reward.reason,
      });
    },
  });
  const giveaways = new GiveawayService({ db, discord, settings, logger, guildId, dispatcher });

  const [raid, spam, lockdownConfig] = await Promise.all([
    security.get("raid"),
    security.get("spam"),
    security.get("lockdown"),
  ]);
  const config = { raid, spam, lockdown: lockdownConfig };

  const ctx: BotContext = {
    db,
    discord,
    logger,
    guildId,
    ownerDiscordId,
    botUserId: options.botUserId,
    messageContentIntent: options.messageContentIntent,
    authz,
    entitlements,
    settings,
    notifications,
    dispatcher,
    security,
    verification,
    lockdown,
    raid: new RaidDetector(raid),
    analyzer: new MessageAnalyzer(spam),
    moderation,
    automod,
    monitor,
    tickets,
    economy,
    engagement,
    giveaways,
    config,
    refreshConfig: async () => {
      const [nextRaid, nextSpam, nextLockdown] = await Promise.all([
        security.get("raid"),
        security.get("spam"),
        security.get("lockdown"),
      ]);
      config.raid = nextRaid;
      config.spam = nextSpam;
      config.lockdown = nextLockdown;
      ctx.raid.updateConfig(nextRaid);
      ctx.analyzer.updateConfig(nextSpam);
    },
  };
  return ctx;
}
