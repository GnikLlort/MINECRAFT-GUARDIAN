import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { ConfigurationError, type LogLevel } from "@guardian/shared";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

const SNOWFLAKE = /^\d{17,20}$/;

/** Cloudflare's public test keys. They must never run in production. */
const TURNSTILE_TEST_KEY_PREFIXES = [
  "1x00000000000000000000",
  "2x00000000000000000000",
  "3x00000000000000000000",
];
const EXAMPLE_SECRETS = ["change-me", "changeme", "replace-me", "your-secret-here", "example"];

const envBoolean = (defaultValue: boolean) =>
  z
    .enum(["true", "false", "1", "0", "yes", "no"])
    .optional()
    .transform((value) =>
      value === undefined ? defaultValue : value === "true" || value === "1" || value === "yes",
    );

const envInt = (defaultValue: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined || value.trim() === "" ? defaultValue : Number(value)))
    .refine((value) => Number.isInteger(value) && value >= min && value <= max, {
      message: `must be an integer between ${min} and ${max}`,
    });

const snowflake = (label: string) =>
  z.string().regex(SNOWFLAKE, `${label} must be a Discord snowflake (17-20 digits)`);

const postgresUrl = z
  .string()
  .min(1, "DATABASE_URL is required")
  .refine((value) => value.startsWith("postgres://") || value.startsWith("postgresql://"), {
    message: "DATABASE_URL must be a postgres:// or postgresql:// connection string",
  });

const appUrl = z
  .url("APP_URL must be an absolute URL, for example https://guardian.example.com")
  .refine((value) => value.startsWith("https://") || value.startsWith("http://"), {
    message: "APP_URL must use http or https",
  });

/* -------------------------------------------------------------------------- */
/* Schemas                                                                     */
/* -------------------------------------------------------------------------- */

const baseSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  APP_URL: appUrl,
  /** Optional; must match the host of APP_URL when provided. */
  APP_HOSTNAME: z.string().min(1).optional(),
  DATABASE_URL: postgresUrl.optional(),
  APP_DATABASE_URL: postgresUrl.optional(),
  AUTH_DATABASE_URL: postgresUrl.optional(),
  BOT_DATABASE_URL: postgresUrl.optional(),
  WORKER_DATABASE_URL: postgresUrl.optional(),
  MIGRATION_DATABASE_URL: postgresUrl.optional(),
  TENANT_CONTEXT_SIGNING_KEY: z.string().optional(),
  TENANT_CONTEXT_KEY_ID: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .default("current"),
  /**
   * Optional. A single-guild installation keeps it for compatibility; a
   * multi-tenant deployment serves every guild the bot is installed in.
   */
  DISCORD_GUILD_ID: snowflake("DISCORD_GUILD_ID").optional().or(z.literal("")),
  OWNER_DISCORD_ID: snowflake("OWNER_DISCORD_ID"),
});

const botSchema = baseSchema.extend({
  DISCORD_TOKEN: z.string().min(30, "DISCORD_TOKEN is required"),
  DISCORD_CLIENT_ID: snowflake("DISCORD_CLIENT_ID"),
  DISCORD_ENABLE_MESSAGE_CONTENT_INTENT: envBoolean(true),
  BOT_HEALTH_PORT: envInt(8081, 1, 65535),
  BOT_REGISTER_COMMANDS_ON_START: envBoolean(true),
});

const dashboardSchema = baseSchema.extend({
  DISCORD_CLIENT_ID: snowflake("DISCORD_CLIENT_ID"),
  DISCORD_CLIENT_SECRET: z.string().min(20, "DISCORD_CLIENT_SECRET is required"),
  DISCORD_TOKEN: z.string().min(30, "DISCORD_TOKEN is required"),
  BACKUP_ENCRYPTION_KEY: z.string().min(1, "BACKUP_ENCRYPTION_KEY is required"),
  BACKUP_DIR: z.string().min(1).default("/var/lib/minecraft-guardian/backups"),
  BACKUP_RETENTION_DAYS: envInt(30, 1, 3650),
  SESSION_SECRET: z.string().min(32, "SESSION_SECRET must be at least 32 characters"),
  SESSION_TTL_HOURS: envInt(168, 1, 24 * 90),
  TURNSTILE_SITE_KEY: z.string().min(10, "TURNSTILE_SITE_KEY is required"),
  TURNSTILE_SECRET_KEY: z.string().min(10, "TURNSTILE_SECRET_KEY is required"),
  /**
   * Development-only sign-in bypass. Refused in production and compiled out of
   * production builds (the guard uses `process.env.NODE_ENV`, which Next.js
   * replaces at build time).
   */
  AUTH_DEV_BYPASS: envBoolean(false),
  DASHBOARD_PORT: envInt(3000, 1, 65535),
  TRUST_PROXY_HOPS: envInt(1, 0, 5),
});

const workerSchema = baseSchema.extend({
  /** The worker lifts expired timeouts, bans and roles through the bot token. */
  DISCORD_TOKEN: z.string().min(30, "DISCORD_TOKEN is required"),
  BACKUP_ENCRYPTION_KEY: z.string().min(1, "BACKUP_ENCRYPTION_KEY is required"),
  BACKUP_DIR: z.string().min(1).default("/var/lib/minecraft-guardian/backups"),
  BACKUP_RETENTION_DAYS: envInt(30, 1, 3650),
  WORKER_HEALTH_PORT: envInt(8082, 1, 65535),
  PGBOSS_SCHEMA: z
    .string()
    .regex(/^[a-z_][a-z0-9_]{0,49}$/, "PGBOSS_SCHEMA must be a valid lowercase identifier")
    .default("pgboss"),
  MONITOR_CONCURRENCY: envInt(5, 1, 50),
  MONITOR_DISPATCH_SECONDS: envInt(30, 10, 300),
});

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export interface BaseConfig {
  nodeEnv: "development" | "test" | "production";
  isProduction: boolean;
  isDevelopment: boolean;
  isTest: boolean;
  logLevel: LogLevel;
  /** APP_URL without a trailing slash. */
  appUrl: string;
  appHostname: string;
  /** Dashboard/application tenant-data login (guardian_app). */
  databaseUrl: string;
  /** Dashboard identity/auth login; narrowly granted and isolated from tenant business tables. */
  authDatabaseUrl: string;
  /** Bot-specific restricted login (guardian_bot), separate from dashboard. */
  botDatabaseUrl: string;
  /** Worker-specific restricted login (guardian_worker). */
  workerDatabaseUrl: string;
  /** Restricted migration login, used only by the migration CLI. */
  migrationDatabaseUrl: string;
  /** HMAC assertion key; never placed in the PostgreSQL role or SQL environment. */
  tenantContextSigningKey: Buffer | null;
  tenantContextKeyId: string;
  discordGuildId: string;
  /** The immutable owner identity. Compared to OAuth2 user IDs only. */
  ownerDiscordId: string;
}

export interface BotConfig extends BaseConfig {
  discordToken: string;
  discordClientId: string;
  enableMessageContentIntent: boolean;
  healthPort: number;
  registerCommandsOnStart: boolean;
}

export interface DashboardConfig extends BaseConfig {
  discordClientId: string;
  discordClientSecret: string;
  /** Bot token; the dashboard performs Discord actions through the REST adapter. */
  discordToken: string;
  backupEncryptionKey: Buffer;
  backupDir: string;
  backupRetentionDays: number;
  sessionSecret: string;
  sessionTtlHours: number;
  turnstileSiteKey: string;
  turnstileSecretKey: string;
  authDevBypass: boolean;
  port: number;
  trustProxyHops: number;
}

export interface WorkerConfig extends BaseConfig {
  discordToken: string;
  backupEncryptionKey: Buffer;
  backupDir: string;
  backupRetentionDays: number;
  healthPort: number;
  pgBossSchema: string;
  monitorConcurrency: number;
  monitorDispatchSeconds: number;
}

export type EnvSource = Record<string, string | undefined>;

/* -------------------------------------------------------------------------- */
/* Loading                                                                     */
/* -------------------------------------------------------------------------- */

let dotEnvLoaded = false;

/**
 * Loads `.env` from the repository root (or the current working directory)
 * once per process. Real environment variables always win. Container
 * deployments inject variables directly and are unaffected.
 */
export function loadDotEnv(cwd: string = process.cwd()): void {
  if (dotEnvLoaded) return;
  dotEnvLoaded = true;
  for (const candidate of [resolve(cwd, ".env"), resolve(cwd, "../../.env")]) {
    // The ignore comment keeps the Next.js bundler from tracing the whole
    // project because of a runtime check; it is a plain comment elsewhere.
    if (existsSync(/*turbopackIgnore: true*/ candidate)) {
      loadDotenv({ path: candidate, override: false, quiet: true });
      return;
    }
  }
}

function fail(scope: string, issues: { path: PropertyKey[]; message: string }[]): never {
  const lines = issues.map((issue) => `  - ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  throw new ConfigurationError(`Invalid ${scope} configuration:\n${lines.join("\n")}`, { issues });
}

function normaliseAppUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function decodeBackupKey(value: string): Buffer {
  const trimmed = value.trim();
  const buffer = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : Buffer.from(trimmed, "base64");
  if (buffer.length !== 32) {
    throw new ConfigurationError(
      "BACKUP_ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or 64 hex characters). Generate one with: openssl rand -base64 32",
    );
  }
  return buffer;
}

function decodeTenantContextKey(value: string | undefined): Buffer | null {
  if (!value?.trim()) return null;
  const trimmed = value.trim();
  const key = /^[0-9a-fA-F]{64}$/.test(trimmed)
    ? Buffer.from(trimmed, "hex")
    : Buffer.from(trimmed, "base64");
  if (key.length < 32) {
    throw new ConfigurationError(
      "TENANT_CONTEXT_SIGNING_KEY must decode to at least 32 bytes (base64 or 64 hex characters). Generate with: openssl rand -base64 32",
    );
  }
  return key;
}

function postgresRoleName(connectionString: string, label: string): string {
  try {
    return decodeURIComponent(new URL(connectionString).username);
  } catch {
    throw new ConfigurationError(`${label} must be a valid PostgreSQL connection URL`);
  }
}

function toBase(raw: z.infer<typeof baseSchema>): BaseConfig {
  const appUrlValue = normaliseAppUrl(raw.APP_URL);
  const urlHost = new URL(appUrlValue).host;
  const anyDatabaseUrl =
    raw.APP_DATABASE_URL ??
    raw.AUTH_DATABASE_URL ??
    raw.BOT_DATABASE_URL ??
    raw.WORKER_DATABASE_URL ??
    raw.MIGRATION_DATABASE_URL ??
    raw.DATABASE_URL;
  if (!anyDatabaseUrl) {
    throw new ConfigurationError("Set the database URL required by this service");
  }
  const databaseUrl = raw.APP_DATABASE_URL ?? raw.DATABASE_URL ?? anyDatabaseUrl;
  const authDatabaseUrl = raw.AUTH_DATABASE_URL ?? raw.APP_DATABASE_URL ?? raw.DATABASE_URL ?? anyDatabaseUrl;
  const botDatabaseUrl = raw.BOT_DATABASE_URL ?? raw.APP_DATABASE_URL ?? raw.DATABASE_URL ?? anyDatabaseUrl;
  const workerDatabaseUrl =
    raw.WORKER_DATABASE_URL ?? raw.APP_DATABASE_URL ?? raw.DATABASE_URL ?? anyDatabaseUrl;
  const migrationDatabaseUrl = raw.MIGRATION_DATABASE_URL ?? raw.DATABASE_URL ?? anyDatabaseUrl;
  const tenantContextSigningKey = decodeTenantContextKey(raw.TENANT_CONTEXT_SIGNING_KEY);
  if (raw.NODE_ENV === "production") {
    if (!tenantContextSigningKey) {
      throw new ConfigurationError("Production requires TENANT_CONTEXT_SIGNING_KEY");
    }
  }
  if (raw.APP_HOSTNAME && raw.APP_HOSTNAME !== urlHost) {
    throw new ConfigurationError(
      `APP_HOSTNAME (${raw.APP_HOSTNAME}) must match the host of APP_URL (${urlHost})`,
    );
  }
  return {
    nodeEnv: raw.NODE_ENV,
    isProduction: raw.NODE_ENV === "production",
    isDevelopment: raw.NODE_ENV === "development",
    isTest: raw.NODE_ENV === "test",
    logLevel: raw.LOG_LEVEL,
    appUrl: appUrlValue,
    appHostname: raw.APP_HOSTNAME ?? urlHost,
    databaseUrl,
    authDatabaseUrl,
    botDatabaseUrl,
    workerDatabaseUrl,
    migrationDatabaseUrl,
    tenantContextSigningKey,
    tenantContextKeyId: raw.TENANT_CONTEXT_KEY_ID,
    discordGuildId: raw.DISCORD_GUILD_ID ?? "",
    ownerDiscordId: raw.OWNER_DISCORD_ID,
  };
}

export function loadBaseConfig(env: EnvSource = process.env): BaseConfig {
  const parsed = baseSchema.safeParse(env);
  if (!parsed.success) fail("base", parsed.error.issues);
  return toBase(parsed.data);
}

export function loadBotConfig(env: EnvSource = process.env): BotConfig {
  const parsed = botSchema.safeParse(env);
  if (!parsed.success) fail("bot", parsed.error.issues);
  const raw = parsed.data;
  if (raw.NODE_ENV === "production") {
    if (!raw.BOT_DATABASE_URL) throw new ConfigurationError("Production bot requires BOT_DATABASE_URL");
    if (postgresRoleName(raw.BOT_DATABASE_URL, "BOT_DATABASE_URL") !== "guardian_bot") {
      throw new ConfigurationError("BOT_DATABASE_URL must connect directly as guardian_bot");
    }
  }
  return {
    ...toBase(raw),
    discordToken: raw.DISCORD_TOKEN,
    discordClientId: raw.DISCORD_CLIENT_ID,
    enableMessageContentIntent: raw.DISCORD_ENABLE_MESSAGE_CONTENT_INTENT,
    healthPort: raw.BOT_HEALTH_PORT,
    registerCommandsOnStart: raw.BOT_REGISTER_COMMANDS_ON_START,
  };
}

export function loadDashboardConfig(env: EnvSource = process.env): DashboardConfig {
  const parsed = dashboardSchema.safeParse(env);
  if (!parsed.success) fail("dashboard", parsed.error.issues);
  const raw = parsed.data;

  if (raw.NODE_ENV === "production") {
    if (!raw.APP_DATABASE_URL) {
      throw new ConfigurationError("Production dashboard requires APP_DATABASE_URL for tenant data");
    }
    if (!raw.AUTH_DATABASE_URL) {
      throw new ConfigurationError(
        "Production dashboard requires AUTH_DATABASE_URL for the restricted identity role",
      );
    }
    if (postgresRoleName(raw.AUTH_DATABASE_URL, "AUTH_DATABASE_URL") !== "guardian_auth") {
      throw new ConfigurationError("AUTH_DATABASE_URL must connect directly as guardian_auth");
    }
    if (postgresRoleName(raw.APP_DATABASE_URL!, "APP_DATABASE_URL") !== "guardian_app") {
      throw new ConfigurationError("APP_DATABASE_URL must connect directly as guardian_app");
    }
    if (raw.AUTH_DEV_BYPASS) {
      throw new ConfigurationError("AUTH_DEV_BYPASS must not be enabled in production");
    }
    if (TURNSTILE_TEST_KEY_PREFIXES.some((prefix) => raw.TURNSTILE_SECRET_KEY.startsWith(prefix))) {
      throw new ConfigurationError("Cloudflare Turnstile test keys must not be used in production");
    }
    if (EXAMPLE_SECRETS.some((example) => raw.SESSION_SECRET.toLowerCase().includes(example))) {
      throw new ConfigurationError("SESSION_SECRET still contains an example value");
    }
    if (!raw.APP_URL.startsWith("https://")) {
      throw new ConfigurationError("APP_URL must use https in production");
    }
  }

  return {
    ...toBase(raw),
    discordClientId: raw.DISCORD_CLIENT_ID,
    discordClientSecret: raw.DISCORD_CLIENT_SECRET,
    discordToken: raw.DISCORD_TOKEN,
    backupEncryptionKey: decodeBackupKey(raw.BACKUP_ENCRYPTION_KEY),
    backupDir: raw.BACKUP_DIR,
    backupRetentionDays: raw.BACKUP_RETENTION_DAYS,
    sessionSecret: raw.SESSION_SECRET,
    sessionTtlHours: raw.SESSION_TTL_HOURS,
    turnstileSiteKey: raw.TURNSTILE_SITE_KEY,
    turnstileSecretKey: raw.TURNSTILE_SECRET_KEY,
    authDevBypass: raw.AUTH_DEV_BYPASS,
    port: raw.DASHBOARD_PORT,
    trustProxyHops: raw.TRUST_PROXY_HOPS,
  };
}

export function loadWorkerConfig(env: EnvSource = process.env): WorkerConfig {
  const parsed = workerSchema.safeParse(env);
  if (!parsed.success) fail("worker", parsed.error.issues);
  const raw = parsed.data;
  if (raw.NODE_ENV === "production") {
    if (!raw.WORKER_DATABASE_URL) {
      throw new ConfigurationError("Production worker requires WORKER_DATABASE_URL");
    }
    if (postgresRoleName(raw.WORKER_DATABASE_URL, "WORKER_DATABASE_URL") !== "guardian_worker") {
      throw new ConfigurationError("WORKER_DATABASE_URL must connect directly as guardian_worker");
    }
  }
  return {
    ...toBase(raw),
    discordToken: raw.DISCORD_TOKEN,
    backupEncryptionKey: decodeBackupKey(raw.BACKUP_ENCRYPTION_KEY),
    backupDir: raw.BACKUP_DIR,
    backupRetentionDays: raw.BACKUP_RETENTION_DAYS,
    healthPort: raw.WORKER_HEALTH_PORT,
    pgBossSchema: raw.PGBOSS_SCHEMA,
    monitorConcurrency: raw.MONITOR_CONCURRENCY,
    monitorDispatchSeconds: raw.MONITOR_DISPATCH_SECONDS,
  };
}

/**
 * Validates the immutable owner identity on its own. Used by the bootstrap
 * procedure and the owner CLI before the database is touched.
 */
export function requireOwnerDiscordId(env: EnvSource = process.env): string {
  const value = env.OWNER_DISCORD_ID?.trim();
  if (!value) {
    throw new ConfigurationError(
      "OWNER_DISCORD_ID is not set. The application refuses to start without an immutable owner identity.",
    );
  }
  if (!SNOWFLAKE.test(value)) {
    throw new ConfigurationError(
      "OWNER_DISCORD_ID must be a Discord user ID (17-20 digits). Enable Developer Mode in Discord, right-click your profile and choose Copy User ID.",
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Shared constants                                                            */
/* -------------------------------------------------------------------------- */

export const SESSION_COOKIE_NAME = "mg_session";
export const CSRF_COOKIE_NAME = "mg_csrf";
/** Remembers the last Discord server selected in the dashboard (tenant UUID). */
export const TENANT_COOKIE_NAME = "mg_tenant";
/** Set by the install flow so its callback can be tied to the initiating browser. */
export const INSTALL_COOKIE_NAME = "mg_install";
export const CSRF_HEADER_NAME = "x-csrf-token";
export const VERIFY_COOKIE_NAME = "mg_verify";
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const DISCORD_OAUTH_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";
export const DISCORD_OAUTH_TOKEN_URL = "https://discord.com/api/oauth2/token";
export const DISCORD_OAUTH_REVOKE_URL = "https://discord.com/api/oauth2/token/revoke";
/**
 * `guilds` is required to list the servers a user can administer; it is read
 * once during login and never persisted.
 */
export const DISCORD_OAUTH_SCOPES = ["identify", "guilds", "guilds.members.read"] as const;

export const DISCORD_BOT_INSTALL_SCOPES = "bot applications.commands" as const;

/** Numeric Discord permission flags used by the install flow. */
export const DISCORD_PERMISSION_BITS = {
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  ADD_REACTIONS: 1n << 6n,
  ATTACH_FILES: 1n << 15n,
  EMBED_LINKS: 1n << 14n,
  MANAGE_MESSAGES: 1n << 13n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_ROLES: 1n << 28n,
  KICK_MEMBERS: 1n << 1n,
  BAN_MEMBERS: 1n << 2n,
  MODERATE_MEMBERS: 1n << 40n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  VIEW_AUDIT_LOG: 1n << 7n,
} as const;

/**
 * The permissions Guardian asks for on install. Administrator is deliberately
 * not included; missing permissions are reported instead of silently escalated.
 */
export const DISCORD_BOT_REQUIRED_PERMISSIONS = [
  "VIEW_CHANNEL",
  "SEND_MESSAGES",
  "ADD_REACTIONS",
  "ATTACH_FILES",
  "EMBED_LINKS",
  "MANAGE_MESSAGES",
  "MANAGE_CHANNELS",
  "MANAGE_ROLES",
  "KICK_MEMBERS",
  "BAN_MEMBERS",
  "MODERATE_MEMBERS",
  "READ_MESSAGE_HISTORY",
  "VIEW_AUDIT_LOG",
] as const satisfies readonly (keyof typeof DISCORD_PERMISSION_BITS)[];

export function discordBotPermissionsBitfield(): bigint {
  return DISCORD_BOT_REQUIRED_PERMISSIONS.reduce((mask, name) => mask | DISCORD_PERMISSION_BITS[name], 0n);
}

/** URL of Discord's bot authorisation screen (the "Add to Discord" flow). */
export function buildBotInstallUrl(input: {
  clientId: string;
  guildId?: string | null;
  state?: string | null;
  disableGuildSelect?: boolean;
}): string {
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("scope", DISCORD_BOT_INSTALL_SCOPES);
  url.searchParams.set("permissions", discordBotPermissionsBitfield().toString());
  if (input.guildId) url.searchParams.set("guild_id", input.guildId);
  if (input.disableGuildSelect) url.searchParams.set("disable_guild_select", "true");
  if (input.state) url.searchParams.set("state", input.state);
  return url.toString();
}
/** The Turnstile widget action expected for member verification. */
export const TURNSTILE_VERIFICATION_ACTION = "discord_verification";
export const TURNSTILE_SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Turnstile tokens are single-use and valid for five minutes. */
export const TURNSTILE_TOKEN_TTL_SECONDS = 300;

export const CLOUDFLARE_TURNSTILE_TEST_KEYS = {
  siteKeyAlwaysPass: "1x00000000000000000000AA",
  siteKeyAlwaysFail: "2x00000000000000000000AB",
  siteKeyInteractive: "3x00000000000000000000FF",
  secretAlwaysPass: "1x0000000000000000000000000000000AA",
  secretAlwaysFail: "2x0000000000000000000000000000000AA",
  secretAlreadySpent: "3x0000000000000000000000000000000AA",
  dummyToken: "XXXX.DUMMY.TOKEN.XXXX",
} as const;
