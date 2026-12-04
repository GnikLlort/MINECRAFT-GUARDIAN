import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const tenantStatusEnum = pgEnum("tenant_status", [
  "active",
  "suspended",
  "pending_installation",
  "deleted",
]);

export const tenantMemberRoleEnum = pgEnum("tenant_member_role", [
  "TENANT_OWNER",
  "TENANT_ADMIN",
  "TENANT_MODERATOR",
  "TENANT_VIEWER",
]);

/** Why a Discord account holds a role in a tenant. */
export const tenantMemberSourceEnum = pgEnum("tenant_member_source", [
  "discord_permission",
  "manual",
  "platform",
  "migration",
]);

export const subscriptionStatusEnum = pgEnum("subscription_status", [
  "trialing",
  "active",
  "past_due",
  "canceled",
  "suspended",
]);

export const planIntervalEnum = pgEnum("plan_interval", ["none", "month", "year"]);

export const subscriptionSourceEnum = pgEnum("subscription_source", [
  "default",
  "manual",
  "billing",
  "migration",
]);

export const tenantIntegrationKindEnum = pgEnum("tenant_integration_kind", [
  "discord",
  "minecraft",
  "billing",
  "webhook",
]);

/* -------------------------------------------------------------------------- */
/* Tenants                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * One Discord guild = one tenant. `guild_id` is the Discord snowflake and the
 * only external identifier; `id` is the internal identifier every tenant-owned
 * row references. A guild can therefore never be impersonated by a caller that
 * knows only the snowflake.
 */
export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    guildId: text("guild_id").notNull().unique(),
    name: text("name"),
    iconUrl: text("icon_url"),
    /** Discord guild owner at installation time. Informational only. */
    guildOwnerDiscordId: text("guild_owner_discord_id"),
    status: tenantStatusEnum("status").notNull().default("active"),
    botInstalled: boolean("bot_installed").notNull().default(false),
    /** Discord permission bitfield the bot currently has, as a decimal string. */
    botPermissions: text("bot_permissions"),
    botJoinedAt: timestamp("bot_joined_at", { withTimezone: true }),
    botLastValidatedAt: timestamp("bot_last_validated_at", { withTimezone: true }),
    memberCount: integer("member_count"),
    onboardingCompletedAt: timestamp("onboarding_completed_at", { withTimezone: true }),
    suspendedAt: timestamp("suspended_at", { withTimezone: true }),
    suspendedBy: text("suspended_by"),
    suspendedReason: text("suspended_reason"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("tenants_status_idx").on(table.status, table.deletedAt),
    index("tenants_guild_idx").on(table.guildId),
    check("tenants_guild_snowflake", sql`${table.guildId} ~ '^[0-9]{17,20}$'`),
    check(
      "tenants_status_deleted_consistency",
      sql`(${table.status} = 'deleted') = (${table.deletedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * Tenant-scoped reference used by every tenant-owned table. `onDelete:
 * cascade` is only reachable through an explicit, audited hard purge; ordinary
 * deletion is a soft delete of the tenant.
 */
export const tenantRef = () =>
  uuid("tenant_id")
    .notNull()
    .references(() => tenants.id, { onDelete: "cascade" });

/** For records that may legitimately belong to the platform (jobs, approvals). */
export const optionalTenantRef = () => uuid("tenant_id").references(() => tenants.id, {
  onDelete: "cascade",
});

/**
 * Like `optionalTenantRef` but without a foreign key. The append-only audit
 * log must survive a tenant purge and must never be rewritten, so its tenant
 * association is validated by the application instead.
 */
export const unlinkedTenantRef = () => uuid("tenant_id");

/* -------------------------------------------------------------------------- */
/* Membership                                                                  */
/* -------------------------------------------------------------------------- */

export const tenantMembers = pgTable(
  "tenant_members",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    role: tenantMemberRoleEnum("role").notNull(),
    source: tenantMemberSourceEnum("source").notNull().default("manual"),
    grantedBy: text("granted_by"),
    reason: text("reason"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("tenant_members_active_uniq")
      .on(table.tenantId, table.discordId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("tenant_members_discord_idx").on(table.discordId, table.revokedAt),
    index("tenant_members_tenant_idx").on(table.tenantId, table.role),
    check("tenant_members_discord_snowflake", sql`${table.discordId} ~ '^[0-9]{17,20}$'`),
  ],
);

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export const tenantSettings = pgTable(
  "tenant_settings",
  {
    tenantId: tenantRef(),
    key: text("key").notNull(),
    value: jsonb("value").$type<unknown>().notNull(),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.key] })],
);

/* -------------------------------------------------------------------------- */
/* Plans, subscriptions and entitlements                                       */
/* -------------------------------------------------------------------------- */

/**
 * Plans are data, never code. Prices are nullable on purpose: a plan without a
 * price cannot be sold, and no price is invented by the application.
 */
export const plans = pgTable(
  "plans",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    priceCents: integer("price_cents"),
    currency: text("currency").notNull().default("USD"),
    billingInterval: planIntervalEnum("billing_interval").notNull().default("month"),
    isPublic: boolean("is_public").notNull().default(false),
    selfService: boolean("self_service").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("plans_price_non_negative", sql`${table.priceCents} IS NULL OR ${table.priceCents} >= 0`),
    check("plans_currency_format", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    index("plans_public_idx").on(table.isPublic, table.sortOrder),
  ],
);

/** Feature key → enabled/limit for one plan. `limit_value` NULL = unlimited. */
export const planEntitlements = pgTable(
  "plan_entitlements",
  {
    planId: uuid("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    feature: text("feature").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    limitValue: integer("limit_value"),
    notes: text("notes"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.planId, table.feature] }),
    check("plan_entitlements_limit_non_negative", sql`${table.limitValue} IS NULL OR ${table.limitValue} >= 0`),
    check("plan_entitlements_feature_format", sql`${table.feature} ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'`),
  ],
);

export const tenantSubscriptions = pgTable(
  "tenant_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    planId: uuid("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "restrict" }),
    status: subscriptionStatusEnum("status").notNull().default("active"),
    source: subscriptionSourceEnum("source").notNull().default("default"),
    currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    /** Opaque identifiers of an external billing provider. Never a token. */
    billingCustomerRef: text("billing_customer_ref"),
    billingSubscriptionRef: text("billing_subscription_ref"),
    createdBy: text("created_by"),
    canceledAt: timestamp("canceled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One live subscription per tenant; history is kept by ending the old row.
    uniqueIndex("tenant_subscriptions_active_uniq")
      .on(table.tenantId)
      .where(sql`${table.status} IN ('trialing','active','past_due')`),
    index("tenant_subscriptions_plan_idx").on(table.planId, table.status),
  ],
);

/** Platform-owner overrides on top of the plan. A row always wins. */
export const tenantFeatureEntitlements = pgTable(
  "tenant_feature_entitlements",
  {
    tenantId: tenantRef(),
    feature: text("feature").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    limitValue: integer("limit_value"),
    reason: text("reason"),
    grantedBy: text("granted_by").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.feature] }),
    check(
      "tenant_feature_entitlements_limit_non_negative",
      sql`${table.limitValue} IS NULL OR ${table.limitValue} >= 0`,
    ),
  ],
);

/* -------------------------------------------------------------------------- */
/* Tenant audit and integrations                                               */
/* -------------------------------------------------------------------------- */

export const tenantAuditLogs = pgTable(
  "tenant_audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    actorId: text("actor_id").notNull(),
    actorType: text("actor_type").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    result: text("result").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("tenant_audit_logs_tenant_idx").on(table.tenantId, table.createdAt),
    index("tenant_audit_logs_action_idx").on(table.tenantId, table.action, table.createdAt),
    check("tenant_audit_logs_result_check", sql`${table.result} IN ('success','failure')`),
  ],
);

/**
 * Credentials for external services. `secretCiphertext` holds an encrypted
 * blob; it is never selected by the dashboard read models and never logged.
 */
export const tenantIntegrations = pgTable(
  "tenant_integrations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    kind: tenantIntegrationKindEnum("kind").notNull(),
    name: text("name").notNull(),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    secretCiphertext: text("secret_ciphertext"),
    status: text("status").notNull().default("configured"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("tenant_integrations_name_uniq").on(table.tenantId, table.kind, table.name),
    index("tenant_integrations_tenant_idx").on(table.tenantId, table.kind),
  ],
);
