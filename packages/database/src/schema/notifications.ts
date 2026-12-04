import { sql } from "drizzle-orm";
import { tenantRef } from "./tenant.js";
import {
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Notification destinations                                                   */
/* -------------------------------------------------------------------------- */

/**
 * One row per notification category. The category itself is validated against
 * the catalog in `@guardian/notifications`; the database only enforces the
 * shape so that a renamed category never breaks a migration.
 *
 * A missing row means "not configured": the producer then uses its legacy
 * setting (or, for non-sensitive categories, the channel of the entity the
 * event belongs to). `channel_id` is null when the category is configured but
 * has no destination, which disables delivery without losing the choice of
 * `enabled`.
 */
export const notificationRoutes = pgTable(
  "notification_routes",
  {
    tenantId: tenantRef(),
    category: text("category").notNull(),
    channelId: text("channel_id"),
    enabled: boolean("enabled").notNull().default(true),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.category] }),
    check(
      "notification_routes_category_format",
      sql`${table.category} ~ '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$'`,
    ),
    check(
      "notification_routes_channel_snowflake",
      sql`${table.channelId} IS NULL OR ${table.channelId} ~ '^[0-9]{17,20}$'`,
    ),
  ],
);

/* -------------------------------------------------------------------------- */
/* Automatic server setup                                                      */
/* -------------------------------------------------------------------------- */

/** How members and staff may use a channel the setup creates or adopts. */
export type ChannelVisibility =
  | "public_readonly"
  | "public_chat"
  | "staff_only"
  | "staff_log"
  | "support_team";

export type ChannelSetupItemStatus = "pending" | "created" | "reused" | "skipped" | "failed";

/**
 * One planned category or text channel. The whole plan is stored as JSON so
 * that a half-finished run can be resumed exactly where it stopped: every
 * item keeps its own status, the resulting channel ID and any error.
 */
export interface ChannelSetupItem {
  /** Stable key, for example `category:COMMUNITY` or `channel:level-ups`. */
  key: string;
  kind: "category" | "text";
  /** Channel name without the leading `#`. */
  name: string;
  /** Key of the category item this channel belongs to, if any. */
  parentKey: string | null;
  topic: string | null;
  visibility: ChannelVisibility;
  /** Roles that keep access to a non-public channel. */
  staffRoleIds: string[];
  /** `create` makes a new channel, `reuse` adopts an existing one. */
  action: "create" | "reuse" | "skip";
  existingChannelId: string | null;
  /**
   * Explicit approval to apply the visibility preset to an existing channel.
   * Without it the overwrites of a reused channel are never touched.
   */
  applyPermissions: boolean;
  /** Notification categories that are routed to this channel. */
  links: string[];
  status: ChannelSetupItemStatus;
  /** Channel ID once the item has been created or reused. */
  channelId: string | null;
  error: string | null;
}

export interface ChannelSetupRole {
  name: string;
  /** Set once the role exists or was created. */
  roleId: string | null;
  status: "pending" | "created" | "existing" | "failed";
  error: string | null;
}

export type ChannelSetupStatus = "draft" | "confirmed" | "running" | "completed" | "partial" | "failed";

export const channelSetupOperations = pgTable(
  "channel_setup_operations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    status: text("status").$type<ChannelSetupStatus>().notNull().default("draft"),
    items: jsonb("items").$type<ChannelSetupItem[]>().notNull().default([]),
    roles: jsonb("roles").$type<ChannelSetupRole[]>().notNull().default([]),
    /** Guild roles the owner selected for staff access, by group key. */
    staffRoleIds: jsonb("staff_role_ids").$type<string[]>().notNull().default([]),
    createdBy: text("created_by").notNull(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // At most one run per guild: a second confirmation cannot start while
    // another is applying changes, so concurrent requests cannot duplicate.
    uniqueIndex("channel_setup_operations_running_uniq")
      .on(table.tenantId)
      .where(sql`${table.status} = 'running'`),
    index("channel_setup_operations_guild_idx").on(table.tenantId, table.createdAt),
    check(
      "channel_setup_operations_status_check",
      sql`${table.status} IN ('draft','confirmed','running','completed','partial','failed')`,
    ),
    check(
      "channel_setup_operations_guild_snowflake",
      sql`${table.guildId} ~ '^[0-9]{17,20}$'`,
    ),
  ],
);

/**
 * Channels and categories the application created or adopted, with the
 * purpose they were created for. The unique index is what makes a retry
 * idempotent: a channel that already has a row is never created twice.
 */
export const managedChannels = pgTable(
  "managed_channels",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    parentChannelId: text("parent_channel_id"),
    kind: text("kind").$type<"category" | "text">().notNull(),
    /** The plan key the channel was created for. */
    purpose: text("purpose").notNull(),
    name: text("name").notNull(),
    visibility: text("visibility").$type<ChannelVisibility>().notNull(),
    operationId: uuid("operation_id").references(() => channelSetupOperations.id, {
      onDelete: "set null",
    }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("managed_channels_guild_channel_uniq").on(table.tenantId, table.channelId),
    index("managed_channels_purpose_idx").on(table.tenantId, table.purpose),
    check("managed_channels_kind_check", sql`${table.kind} IN ('category','text')`),
    check(
      "managed_channels_visibility_check",
      sql`${table.visibility} IN ('public_readonly','public_chat','staff_only','staff_log','support_team')`,
    ),
    check("managed_channels_channel_snowflake", sql`${table.channelId} ~ '^[0-9]{17,20}$'`),
    check(
      "managed_channels_parent_snowflake",
      sql`${table.parentChannelId} IS NULL OR ${table.parentChannelId} ~ '^[0-9]{17,20}$'`,
    ),
  ],
);
