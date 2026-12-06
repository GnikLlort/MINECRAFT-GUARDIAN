import { loadBotConfig, loadDotEnv } from "@guardian/config";
import { createDatabase, currentGuildId } from "@guardian/database";
import { DiscordRestGateway } from "@guardian/discord";
import { createHealthServer, createLogger, type HealthCheck } from "@guardian/shared";
import { Events } from "discord.js";
import { attachHandlers, createClient, registerCommands } from "./client.js";
import { BotRuntime } from "./runtime.js";

/** How often the in-memory raid and spam settings are re-read. */
const CONFIG_REFRESH_MS = 60_000;

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadBotConfig();
  const logger = createLogger({ service: "bot", level: config.logLevel });

  const database = createDatabase({
    connectionString: config.botDatabaseUrl,
    max: 8,
    applicationName: "guardian-bot",
    ...(config.tenantContextSigningKey
      ? {
          tenantContextSecret: config.tenantContextSigningKey,
          tenantContextRole: "guardian_bot" as const,
          tenantContextKeyId: config.tenantContextKeyId,
        }
      : {}),
  });
  // Owner bootstrap is a separate operator action. Runtime roles must not
  // perform unscoped platform writes during startup.

  const discord = new DiscordRestGateway({
    token: config.discordToken,
    // The guild is resolved per call from the active tenant scope.
    guildId: () => {
      const guildId = currentGuildId();
      if (!guildId) throw new Error("Discord guild id must be resolved from a tenant context");
      return guildId;
    },
    logger,
  });
  const client = createClient({ enableMessageContentIntent: config.enableMessageContentIntent });
  await client.login(config.discordToken);
  const botUserId = client.user?.id;
  if (!botUserId) throw new Error("Discord login did not return a bot user");

  if (config.registerCommandsOnStart) {
    const count = await registerCommands({
      token: config.discordToken,
      clientId: config.discordClientId,
      // Global commands work in every server the bot joins. A legacy
      // single-guild deployment can still pin them with DISCORD_GUILD_ID.
      guildId: config.discordGuildId || null,
    });
    logger.info({ commands: count }, "slash commands registered");
  }

  const runtime = new BotRuntime({
    db: database.db,
    discord,
    logger,
    ownerDiscordId: config.ownerDiscordId,
    publicBaseUrl: config.appUrl,
    expectedHostname: config.appHostname,
    botUserId,
    messageContentIntent: config.enableMessageContentIntent,
  });
  attachHandlers(client, { runtime });

  // Server provisioning is event driven. It never trusts a browser: the guild
  // object comes from Discord's gateway.
  client.on(Events.GuildCreate, (guild) => {
    void runtime
      .provision({
        guildId: guild.id,
        name: guild.name,
        iconUrl: guild.iconURL(),
        ownerId: guild.ownerId,
        memberCount: guild.memberCount,
      })
      .catch((error: unknown) =>
        logger.error({ err: error, guildId: guild.id }, "tenant provisioning failed"),
      );
  });
  client.on(Events.GuildDelete, (guild) => {
    void runtime
      .recordRemoval(guild.id)
      .catch((error: unknown) =>
        logger.error({ err: error, guildId: guild.id }, "recording bot removal failed"),
      );
  });

  const refresh = setInterval(() => {
    void runtime
      .refreshAll()
      .catch((error: unknown) => logger.error({ err: error }, "security config refresh failed"));
  }, CONFIG_REFRESH_MS);
  refresh.unref();

  let stopping = false;
  const health = createHealthServer({
    service: "bot",
    port: config.healthPort,
    logger,
    liveness: () => !stopping && client.isReady(),
    readiness: async () => {
      const checks: Record<string, HealthCheck> = {
        discord: {
          status: client.isReady() ? "ok" : "fail",
          message: client.isReady() ? undefined : "gateway not connected",
        },
      };
      try {
        await database.pool.query("SELECT 1");
        checks.database = { status: "ok" };
      } catch (error) {
        checks.database = {
          status: "fail",
          message: error instanceof Error ? error.message : "database unreachable",
        };
      }
      return checks;
    },
  });
  await health.start();
  logger.info(
    { port: config.healthPort, botUserId, messageContent: config.enableMessageContentIntent },
    "bot ready",
  );

  const shutdown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "shutting down");
    void (async () => {
      try {
        clearInterval(refresh);
        await health.stop();
        await client.destroy();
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
