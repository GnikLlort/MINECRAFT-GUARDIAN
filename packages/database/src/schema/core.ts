import { sql } from "drizzle-orm";
import { optionalTenantRef } from "./tenant.js";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const appRoleEnum = pgEnum("app_role", [
  "OWNER",
  "ADMINISTRATOR",
  "HEAD_MODERATOR",
  "MODERATOR",
  "SUPPORT",
  "MEMBER",
]);

export const permissionEffectEnum = pgEnum("permission_effect", ["allow", "deny"]);

export const oauthPurposeEnum = pgEnum("oauth_purpose", [
  "dashboard_login",
  "verification",
  "bot_install",
  "guild_sync",
]);

/* -------------------------------------------------------------------------- */
/* Guild + settings                                                            */
/* -------------------------------------------------------------------------- */

/**
 * The single configured guild. There is deliberately no multi-tenant layer:
 * exactly one row exists, created on first bootstrap.
 */
export const guildConfig = pgTable("guild_config", {
  id: uuid("id").defaultRandom().primaryKey(),
  guildId: text("guild_id").notNull().unique(),
  name: text("name"),
  botJoinedAt: timestamp("bot_joined_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Key/value application settings. Each domain package owns the Zod schema for
 * its own keys and reads them through `SettingsRepository`, so configuration
 * is validated at the domain boundary rather than by the database.
 */
export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<unknown>().notNull(),
  version: integer("version").notNull().default(1),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/* -------------------------------------------------------------------------- */
/* Users and sessions                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Every Discord account the application has seen. `username` and
 * `globalName` are display data only and are never used for authorisation.
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    discordId: text("discord_id").notNull().unique(),
    username: text("username"),
    globalName: text("global_name"),
    avatarUrl: text("avatar_url"),
    isBot: boolean("is_bot").notNull().default(false),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [index("users_last_seen_idx").on(table.lastSeenAt)],
);

/**
 * Dashboard sessions. Only the SHA-256 hash of the session token is stored;
 * the cookie value is never persisted.
 */
export const dashboardSessions = pgTable(
  "dashboard_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    /** The tenant the session currently has selected. Re-validated per request. */
    tenantId: optionalTenantRef(),
    csrfToken: text("csrf_token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastActiveAt: timestamp("last_active_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedReason: text("revoked_reason"),
  },
  (table) => [
    index("dashboard_sessions_discord_idx").on(table.discordId),
    index("dashboard_sessions_expires_idx").on(table.expiresAt),
  ],
);

/**
 * Single-use OAuth2 `state` values. The raw state is never stored; the
 * callback consumes the row atomically.
 */
export const oauthStates = pgTable(
  "oauth_states",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    stateHash: text("state_hash").notNull().unique(),
    purpose: oauthPurposeEnum("purpose").notNull(),
    redirectPath: text("redirect_path"),
    /** Authenticated Discord account that initiated bot installation. */
    discordUserId: text("discord_user_id"),
    /** Verification session this login belongs to (verification flow only). */
    verificationSessionId: uuid("verification_session_id"),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (table) => [
    index("oauth_states_expires_idx").on(table.expiresAt),
    index("oauth_states_discord_user_id_idx").on(table.discordUserId),
  ],
);

/* -------------------------------------------------------------------------- */
/* Application roles and permission overrides                                  */
/* -------------------------------------------------------------------------- */

/**
 * Assignment of an application role to a Discord account. The role →
 * permission mapping lives in `packages/permissions` (typed, reviewed code);
 * this table records who holds which role and the history of changes.
 */
export const applicationRoles = pgTable(
  "application_roles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** NULL only for platform staff roles; tenant roles always carry a tenant. */
    tenantId: optionalTenantRef(),
    discordId: text("discord_id").notNull(),
    role: appRoleEnum("role").notNull(),
    assignedBy: text("assigned_by").notNull(),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => [
    uniqueIndex("application_roles_active_uniq")
      .on(table.tenantId, table.discordId, table.role)
      .where(sql`${table.revokedAt} IS NULL`),
    index("application_roles_discord_idx").on(table.discordId),
  ],
);

/**
 * Per-permission overrides on top of role permissions. `deny` always wins.
 */
export const permissionAssignments = pgTable(
  "permission_assignments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: optionalTenantRef(),
    discordId: text("discord_id").notNull(),
    permission: text("permission").notNull(),
    effect: permissionEffectEnum("effect").notNull(),
    assignedBy: text("assigned_by").notNull(),
    reason: text("reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
  },
  (table) => [
    uniqueIndex("permission_assignments_active_uniq")
      .on(table.tenantId, table.discordId, table.permission)
      .where(sql`${table.revokedAt} IS NULL`),
    index("permission_assignments_discord_idx").on(table.discordId),
  ],
);
