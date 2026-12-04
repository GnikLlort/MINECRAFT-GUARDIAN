import { sql } from "drizzle-orm";
import { tenantRef } from "./tenant.js";
import {
  bigserial,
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
/* JSONB shapes                                                                */
/* -------------------------------------------------------------------------- */

export interface CaseEvidence {
  channelId?: string;
  messageId?: string;
  messageExcerpt?: string;
  attachments?: { name: string; url: string }[];
  links?: string[];
  automodRuleId?: string;
  riskAssessmentId?: string;
  /** Free-form additional context. */
  notes?: string;
}

export interface AutomodRuleConfig {
  /** banned_word / scam_phrase */
  words?: string[];
  /** flood: max messages */
  maxMessages?: number;
  /** flood: window in seconds */
  windowSeconds?: number;
  /** repeated_message: how many identical messages */
  repeats?: number;
  /** caps: ratio of uppercase letters (0-1) */
  capsRatio?: number;
  /** caps: minimum message length before the rule applies */
  minLength?: number;
  /** mention: max mentions in one message */
  maxPerMessage?: number;
  /** mention: max mentions in a window */
  maxPerWindow?: number;
  /** suspicious_link: domains */
  domains?: string[];
  /** attachment: blocked extensions */
  extensions?: string[];
  /** phishing: whether to check against the built-in heuristics */
  useBuiltInHeuristics?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const caseActionEnum = pgEnum("case_action", [
  "warn",
  "timeout",
  "untimeout",
  "kick",
  "ban",
  "unban",
  "purge",
  "lock",
  "unlock",
  "slowmode",
  "note",
  "quarantine",
  "release",
]);

export const caseSourceEnum = pgEnum("case_source", ["manual", "automod", "system"]);

export const appealStatusEnum = pgEnum("appeal_status", ["none", "pending", "approved", "denied"]);

export const warningSeverityEnum = pgEnum("warning_severity", ["minor", "moderate", "severe"]);

export const punishmentTypeEnum = pgEnum("punishment_type", ["timeout", "ban", "kick", "quarantine"]);

export const punishmentStatusEnum = pgEnum("punishment_status", ["active", "expired", "revoked", "completed"]);

export const automodRuleTypeEnum = pgEnum("automod_rule_type", [
  "spam",
  "flood",
  "phishing",
  "invite",
  "mention",
  "banned_word",
  "repeated_message",
  "caps",
  "scam_phrase",
  "suspicious_link",
  "attachment",
]);

export const automodActionEnum = pgEnum("automod_action", ["log_only", "delete", "warn", "timeout", "kick"]);

/* -------------------------------------------------------------------------- */
/* Cases                                                                       */
/* -------------------------------------------------------------------------- */

export const moderationCases = pgTable(
  "moderation_cases",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    caseNumber: bigserial("case_number", { mode: "number" }).notNull().unique(),
    guildId: text("guild_id").notNull(),
    targetDiscordId: text("target_discord_id").notNull(),
    moderatorDiscordId: text("moderator_discord_id").notNull(),
    action: caseActionEnum("action").notNull(),
    reason: text("reason").notNull(),
    durationSeconds: integer("duration_seconds"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    source: caseSourceEnum("source").notNull().default("manual"),
    evidence: jsonb("evidence").$type<CaseEvidence>().notNull().default({}),
    relatedWarningIds: jsonb("related_warning_ids").$type<string[]>().notNull().default([]),
    appealStatus: appealStatusEnum("appeal_status").notNull().default("none"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    index("moderation_cases_target_idx").on(table.targetDiscordId, table.createdAt),
    index("moderation_cases_moderator_idx").on(table.moderatorDiscordId, table.createdAt),
    index("moderation_cases_action_idx").on(table.action, table.createdAt),
    index("moderation_cases_created_idx").on(table.createdAt),
    index("moderation_cases_tenant_idx").on(table.tenantId, table.createdAt),
  ],
);

export const warnings = pgTable(
  "warnings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => moderationCases.id, { onDelete: "cascade" }),
    targetDiscordId: text("target_discord_id").notNull(),
    moderatorDiscordId: text("moderator_discord_id").notNull(),
    reason: text("reason").notNull(),
    severity: warningSeverityEnum("severity").notNull().default("minor"),
    points: integer("points").notNull().default(1),
    active: boolean("active").notNull().default(true),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedBy: text("removed_by"),
    removalReason: text("removal_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("warnings_target_active_idx").on(table.targetDiscordId, table.active),
    index("warnings_case_idx").on(table.caseId),
  ],
);

export const punishments = pgTable(
  "punishments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => moderationCases.id, { onDelete: "cascade" }),
    targetDiscordId: text("target_discord_id").notNull(),
    type: punishmentTypeEnum("type").notNull(),
    status: punishmentStatusEnum("status").notNull().default("active"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: text("end_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("punishments_target_status_idx").on(table.targetDiscordId, table.status),
    index("punishments_expiry_idx").on(table.status, table.expiresAt),
  ],
);

export const automodRules = pgTable(
  "automod_rules",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    name: text("name").notNull(),
    type: automodRuleTypeEnum("type").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    config: jsonb("config").$type<AutomodRuleConfig>().notNull().default({}),
    action: automodActionEnum("action").notNull().default("delete"),
    timeoutSeconds: integer("timeout_seconds"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("automod_rules_name_uniq").on(table.tenantId, table.name),
    index("automod_rules_enabled_idx").on(table.tenantId, table.enabled),
  ],
);

export const appeals = pgTable(
  "appeals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => moderationCases.id, { onDelete: "cascade" }),
    targetDiscordId: text("target_discord_id").notNull(),
    submittedBy: text("submitted_by").notNull(),
    reason: text("reason").notNull(),
    status: appealStatusEnum("status").notNull().default("pending"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewNotes: text("review_notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("appeals_pending_uniq")
      .on(table.caseId)
      .where(sql`${table.status} = 'pending'`),
    index("appeals_status_idx").on(table.status, table.createdAt),
    index("appeals_target_idx").on(table.targetDiscordId),
  ],
);

export const moderationEvidence = pgTable(
  "moderation_evidence",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => moderationCases.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    channelId: text("channel_id"),
    messageId: text("message_id"),
    authorId: text("author_id"),
    contentExcerpt: text("content_excerpt"),
    attachmentUrl: text("attachment_url"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("moderation_evidence_case_idx").on(table.caseId)],
);
