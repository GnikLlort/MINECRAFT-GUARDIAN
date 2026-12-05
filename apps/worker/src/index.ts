import { EngagementService, GiveawayService } from "@guardian/community";
import { loadDotEnv, loadWorkerConfig } from "@guardian/config";
import { AuthorizationService } from "@guardian/permissions";
import { SettingsRepository, createDatabase, currentGuildId } from "@guardian/database";
import { DiscordRestGateway } from "@guardian/discord";
import { MinecraftMonitor } from "@guardian/minecraft";
import { NotificationRouter, NotificationService } from "@guardian/notifications";
import { VerificationService } from "@guardian/security";
import { createHealthServer, createLogger } from "@guardian/shared";
import { createWorker } from "./worker.js";

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadWorkerConfig();
  const logger = createLogger({ service: "worker", level: config.logLevel });

  const database = createDatabase({
    connectionString: config.workerDatabaseUrl,
    max: 8,
    applicationName: "guardian-worker",
    ...(config.tenantContextSigningKey
      ? {
          tenantContextSecret: config.tenantContextSigningKey,
          tenantContextRole: "guardian_worker" as const,
          tenantContextKeyId: config.tenantContextKeyId,
        }
      : {}),
  });
  const discord = new DiscordRestGateway({
    token: config.discordToken,
    // Jobs execute inside a tenant scope, which supplies the guild.
    guildId: () => {
      const guildId = currentGuildId();
      if (!guildId) throw new Error("Discord guild id must be resolved from a tenant context");
      return guildId;
    },
    logger,
  });
  const settings = new SettingsRepository(database.db);
  const authz = new AuthorizationService(database.db, config.ownerDiscordId);
  const notifications = new NotificationService(database.db, discord, logger);
  const dispatcher = new NotificationRouter({ db: database.db, notifications, logger });
  const monitor = new MinecraftMonitor({
    db: database.db,
    dispatcher,
    logger,
    concurrency: config.monitorConcurrency,
  });
  const verification = new VerificationService({
    db: database.db,
    discord,
    settings,
    dispatcher,
    logger,
    ownerDiscordId: config.ownerDiscordId,
    isOwner: (discordId) => authz.isTenantOwner(discordId),
    publicBaseUrl: config.appUrl,
    // The worker only releases quarantines and expires links; it never
    // validates a CAPTCHA, so no Turnstile secret is needed here.
    turnstileSecretKey: "",
    expectedHostname: config.appHostname,
  });
  const engagement = new EngagementService({
    db: database.db,
    discord,
    settings,
    logger,
    guildId: config.discordGuildId,
    dispatcher,
  });
  const giveaways = new GiveawayService({
    db: database.db,
    discord,
    settings,
    logger,
    guildId: config.discordGuildId,
    dispatcher,
  });

  let stopping = false;
  const worker = createWorker({
    db: database.db,
    pool: database.pool,
    discord,
    logger,
    guildId: config.discordGuildId,
    monitor,
    notifications,
    dispatcher,
    verification,
    giveaways,
    engagement,
    backup: {
      key: config.backupEncryptionKey,
      directory: config.backupDir,
      retentionDays: config.backupRetentionDays,
    },
    connectionString: config.workerDatabaseUrl,
    pgBossSchema: config.pgBossSchema,
    dispatchSeconds: config.monitorDispatchSeconds,
    enqueue: (queue, payload, options) =>
      worker.boss.send(
        queue,
        payload,
        options?.singletonKey
          ? { singletonKey: options.singletonKey, singletonSeconds: options.singletonSeconds }
          : undefined,
      ),
  });

  const health = createHealthServer({
    service: "worker",
    port: config.healthPort,
    logger,
    liveness: () => !stopping,
    readiness: () => worker.health(),
  });

  await worker.start();
  await health.start();
  logger.info({ port: config.healthPort }, "health server listening");

  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down");
    void (async () => {
      try {
        await health.stop();
        await worker.stop();
        await database.close();
      } catch (error) {
        logger.error({ err: error }, "shutdown failed");
        process.exitCode = 1;
      }
    })();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
