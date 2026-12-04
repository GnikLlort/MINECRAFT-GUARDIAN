import { sql } from "drizzle-orm";
import { tenantRef } from "./tenant.js";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* JSONB shapes                                                                */
/* -------------------------------------------------------------------------- */

export interface PollOption {
  id: string;
  label: string;
}

export interface GiveawayRequirements {
  minAccountAgeDays?: number;
  minLevel?: number;
  requiredRoleIds?: string[];
}

export interface TicketAttachment {
  name: string;
  url: string;
}

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const ticketTypeEnum = pgEnum("ticket_type", [
  "general",
  "technical",
  "player_report",
  "ban_appeal",
  "staff_application",
  "admin_support",
]);

export const ticketStatusEnum = pgEnum("ticket_status", ["open", "claimed", "closed", "archived"]);

export const roleConfigTypeEnum = pgEnum("role_config_type", ["auto", "reaction", "button", "menu", "temporary"]);

export const tempRoleStatusEnum = pgEnum("temp_role_status", ["active", "expired", "removed"]);

export const giveawayStatusEnum = pgEnum("giveaway_status", ["scheduled", "active", "ended", "cancelled"]);

export const suggestionStatusEnum = pgEnum("suggestion_status", [
  "pending",
  "approved",
  "denied",
  "considered",
  "implemented",
]);

export const pollStatusEnum = pgEnum("poll_status", ["draft", "active", "closed"]);

export const eventStatusEnum = pgEnum("event_status", ["scheduled", "active", "completed", "cancelled"]);

export const economyTxTypeEnum = pgEnum("economy_tx_type", [
  "daily",
  "weekly",
  "transfer_in",
  "transfer_out",
  "shop_purchase",
  "admin_adjust",
  "reward",
  "refund",
]);

export const shopItemTypeEnum = pgEnum("shop_item_type", ["role", "cosmetic", "perk"]);

export const announcementStatusEnum = pgEnum("announcement_status", ["pending", "sent", "cancelled", "failed"]);

/** Upper bound for balances: keeps every amount an exact safe integer. */
export const ECONOMY_MAX_BALANCE = 1_000_000_000_000;

/* -------------------------------------------------------------------------- */
/* Tickets                                                                     */
/* -------------------------------------------------------------------------- */

export const tickets = pgTable(
  "tickets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    /**
     * Per-tenant ticket number. The column intentionally has no sequence: a
     * BEFORE INSERT trigger assigns MAX(number) + 1 for the row's tenant under
     * an advisory lock, so numbering restarts at 1 for every tenant and never
     * reveals another tenant's volume.
     */
    number: bigint("number", { mode: "number" }).notNull().default(sql`NULL`),
    guildId: text("guild_id").notNull(),
    type: ticketTypeEnum("type").notNull(),
    status: ticketStatusEnum("status").notNull().default("open"),
    channelId: text("channel_id"),
    ownerDiscordId: text("owner_discord_id").notNull(),
    claimedBy: text("claimed_by"),
    staffDiscordIds: jsonb("staff_discord_ids").$type<string[]>().notNull().default([]),
    subject: text("subject").notNull(),
    closedBy: text("closed_by"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closeReason: text("close_reason"),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    escalatedBy: text("escalated_by"),
    escalationReason: text("escalation_reason"),
    reopenedAt: timestamp("reopened_at", { withTimezone: true }),
    transcript: text("transcript"),
    transcriptGeneratedAt: timestamp("transcript_generated_at", { withTimezone: true }),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("tickets_status_idx").on(table.status, table.lastActivityAt),
    index("tickets_owner_idx").on(table.ownerDiscordId),
    index("tickets_channel_idx").on(table.channelId),
    uniqueIndex("tickets_tenant_number_uniq").on(table.tenantId, table.number),
  ],
);

export const ticketMessages = pgTable(
  "ticket_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    discordMessageId: text("discord_message_id"),
    authorDiscordId: text("author_discord_id").notNull(),
    authorIsStaff: boolean("author_is_staff").notNull().default(false),
    isSystem: boolean("is_system").notNull().default(false),
    content: text("content").notNull(),
    attachments: jsonb("attachments").$type<TicketAttachment[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("ticket_messages_ticket_idx").on(table.ticketId, table.createdAt)],
);

export const ticketEvents = pgTable(
  "ticket_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    actorDiscordId: text("actor_discord_id").notNull(),
    eventType: text("event_type").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("ticket_events_ticket_idx").on(table.ticketId, table.createdAt)],
);

/* -------------------------------------------------------------------------- */
/* Roles                                                                       */
/* -------------------------------------------------------------------------- */

export const roleConfig = pgTable(
  "role_config",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    type: roleConfigTypeEnum("type").notNull(),
    roleId: text("role_id").notNull(),
    label: text("label").notNull(),
    description: text("description"),
    emoji: text("emoji"),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    enabled: boolean("enabled").notNull().default(true),
    config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("role_config_type_idx").on(table.guildId, table.type),
    index("role_config_message_idx").on(table.messageId),
  ],
);

export const temporaryRoles = pgTable(
  "temporary_roles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    roleId: text("role_id").notNull(),
    assignedBy: text("assigned_by").notNull(),
    reason: text("reason"),
    status: tempRoleStatusEnum("status").notNull().default("active"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("temporary_roles_expiry_idx").on(table.status, table.expiresAt),
    index("temporary_roles_discord_idx").on(table.discordId),
  ],
);

/* -------------------------------------------------------------------------- */
/* Giveaways, suggestions, polls, events                                       */
/* -------------------------------------------------------------------------- */

export const giveaways = pgTable(
  "giveaways",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    title: text("title").notNull(),
    description: text("description"),
    prize: text("prize").notNull(),
    winnerCount: integer("winner_count").notNull().default(1),
    status: giveawayStatusEnum("status").notNull().default("active"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull().defaultNow(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    createdBy: text("created_by").notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** Set once the "ending soon" reminder has been queued. */
    endingReminderAt: timestamp("ending_reminder_at", { withTimezone: true }),
    winners: jsonb("winners").$type<string[]>().notNull().default([]),
    requirements: jsonb("requirements").$type<GiveawayRequirements>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("giveaways_status_idx").on(table.status, table.endsAt)],
);

export const giveawayEntries = pgTable(
  "giveaway_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    giveawayId: uuid("giveaway_id")
      .notNull()
      .references(() => giveaways.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    weight: integer("weight").notNull().default(1),
    enteredAt: timestamp("entered_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("giveaway_entries_uniq").on(table.giveawayId, table.discordId)],
);

export const suggestions = pgTable(
  "suggestions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    authorDiscordId: text("author_discord_id").notNull(),
    content: text("content").notNull(),
    status: suggestionStatusEnum("status").notNull().default("pending"),
    staffResponse: text("staff_response"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    upvotes: integer("upvotes").notNull().default(0),
    downvotes: integer("downvotes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("suggestions_status_idx").on(table.status, table.createdAt)],
);

/**
 * One vote per member per suggestion. The row is the authority; the counters
 * on `suggestions` are maintained from it inside the same transaction.
 */
export const suggestionVotes = pgTable(
  "suggestion_votes",
  {
    tenantId: tenantRef(),
    suggestionId: uuid("suggestion_id")
      .notNull()
      .references(() => suggestions.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    /** 1 for an upvote, -1 for a downvote. */
    value: smallint("value").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.suggestionId, table.discordId] }),
    check("suggestion_votes_value_valid", sql`${table.value} IN (-1, 1)`),
  ],
);

export const polls = pgTable(
  "polls",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    messageId: text("message_id"),
    question: text("question").notNull(),
    options: jsonb("options").$type<PollOption[]>().notNull(),
    status: pollStatusEnum("status").notNull().default("active"),
    multipleChoice: boolean("multiple_choice").notNull().default(false),
    anonymous: boolean("anonymous").notNull().default(false),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("polls_status_idx").on(table.status, table.endsAt)],
);

export const pollVotes = pgTable(
  "poll_votes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    pollId: uuid("poll_id")
      .notNull()
      .references(() => polls.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    optionId: text("option_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("poll_votes_uniq").on(table.pollId, table.discordId, table.optionId)],
);

export const events = pgTable(
  "events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    title: text("title").notNull(),
    description: text("description"),
    location: text("location"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    status: eventStatusEnum("status").notNull().default("scheduled"),
    createdBy: text("created_by").notNull(),
    reminderSentAt: timestamp("reminder_sent_at", { withTimezone: true }),
    maxParticipants: integer("max_participants"),
    participants: jsonb("participants").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("events_status_idx").on(table.status, table.startsAt)],
);

/* -------------------------------------------------------------------------- */
/* Leveling                                                                    */
/* -------------------------------------------------------------------------- */

export const levelProfiles = pgTable(
  "level_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    xp: bigint("xp", { mode: "number" }).notNull().default(0),
    level: integer("level").notNull().default(0),
    messageCount: bigint("message_count", { mode: "number" }).notNull().default(0),
    lastXpAt: timestamp("last_xp_at", { withTimezone: true }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("level_profiles_tenant_discord_uniq").on(table.tenantId, table.discordId),
    index("level_profiles_leaderboard_idx").on(table.tenantId, table.level, table.xp),
  ],
);

/* -------------------------------------------------------------------------- */
/* Economy (integer units only)                                                */
/* -------------------------------------------------------------------------- */

export const economyAccounts = pgTable(
  "economy_accounts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
    lifetimeEarned: bigint("lifetime_earned", { mode: "number" }).notNull().default(0),
    lifetimeSpent: bigint("lifetime_spent", { mode: "number" }).notNull().default(0),
    lastDailyAt: timestamp("last_daily_at", { withTimezone: true }),
    lastWeeklyAt: timestamp("last_weekly_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("economy_accounts_tenant_discord_uniq").on(table.tenantId, table.discordId),
    check("economy_accounts_balance_non_negative", sql`${table.balance} >= 0`),
    check("economy_accounts_balance_max", sql`${table.balance} <= ${sql.raw(String(ECONOMY_MAX_BALANCE))}`),
  ],
);

export const economyTransactions = pgTable(
  "economy_transactions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => economyAccounts.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    type: economyTxTypeEnum("type").notNull(),
    /** Signed integer amount in the smallest unit. */
    amount: bigint("amount", { mode: "number" }).notNull(),
    balanceAfter: bigint("balance_after", { mode: "number" }).notNull(),
    counterpartyDiscordId: text("counterparty_discord_id"),
    referenceType: text("reference_type"),
    referenceId: text("reference_id"),
    /** Guarantees a credit/debit is applied at most once. */
    idempotencyKey: text("idempotency_key").notNull(),
    reason: text("reason"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("economy_transactions_idempotency_uniq").on(table.tenantId, table.idempotencyKey),
    index("economy_transactions_discord_idx").on(table.tenantId, table.discordId, table.createdAt),
  ],
);

export const shopItems = pgTable(
  "shop_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    name: text("name").notNull(),
    description: text("description"),
    price: bigint("price", { mode: "number" }).notNull(),
    type: shopItemTypeEnum("type").notNull(),
    roleId: text("role_id"),
    /** null = unlimited */
    stock: integer("stock"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("shop_items_tenant_name_uniq").on(table.tenantId, table.name),
    check("shop_items_price_non_negative", sql`${table.price} >= 0`),
  ],
);

export const inventoryItems = pgTable(
  "inventory_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => shopItems.id, { onDelete: "restrict" }),
    quantity: integer("quantity").notNull().default(1),
    acquiredAt: timestamp("acquired_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("inventory_items_uniq").on(table.tenantId, table.discordId, table.itemId),
    check("inventory_items_quantity_positive", sql`${table.quantity} > 0`),
  ],
);

/* -------------------------------------------------------------------------- */
/* Achievements, starboard, birthdays, announcements                           */
/* -------------------------------------------------------------------------- */

export interface AchievementCondition {
  type: "messages" | "level" | "balance" | "warnings_free_days" | "tickets_opened" | "giveaways_won";
  threshold: number;
}

export const achievements = pgTable("achievements", {
  id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  icon: text("icon"),
  condition: jsonb("condition").$type<AchievementCondition>().notNull(),
  rewardCoins: bigint("reward_coins", { mode: "number" }).notNull().default(0),
  rewardRoleId: text("reward_role_id"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [uniqueIndex("achievements_tenant_key_uniq").on(table.tenantId, table.key)]);

export const memberAchievements = pgTable(
  "member_achievements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    achievementId: uuid("achievement_id")
      .notNull()
      .references(() => achievements.id, { onDelete: "cascade" }),
    grantedAt: timestamp("granted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("member_achievements_uniq").on(table.tenantId, table.discordId, table.achievementId)],
);

export const starboardEntries = pgTable(
  "starboard_entries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    sourceChannelId: text("source_channel_id").notNull(),
    sourceMessageId: text("source_message_id").notNull(),
    starboardChannelId: text("starboard_channel_id"),
    starboardMessageId: text("starboard_message_id"),
    authorDiscordId: text("author_discord_id").notNull(),
    stars: integer("stars").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("starboard_entries_tenant_message_uniq").on(table.tenantId, table.sourceMessageId),
    index("starboard_entries_author_idx").on(table.tenantId, table.authorDiscordId),
  ],
);

export const memberBirthdays = pgTable(
  "member_birthdays",
  {
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    month: integer("month").notNull(),
    day: integer("day").notNull(),
    year: integer("year"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.discordId] }),
    check("member_birthdays_month_range", sql`${table.month} BETWEEN 1 AND 12`),
    check("member_birthdays_day_range", sql`${table.day} BETWEEN 1 AND 31`),
    index("member_birthdays_month_day_idx").on(table.month, table.day),
  ],
);

export const scheduledAnnouncements = pgTable(
  "scheduled_announcements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    channelId: text("channel_id").notNull(),
    content: text("content").notNull(),
    scheduledFor: timestamp("scheduled_for", { withTimezone: true }).notNull(),
    status: announcementStatusEnum("status").notNull().default("pending"),
    createdBy: text("created_by").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("scheduled_announcements_status_idx").on(table.status, table.scheduledFor)],
);
