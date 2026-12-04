import { sql } from "drizzle-orm";
import { tenantRef } from "./tenant.js";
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
/* JSONB shapes                                                                */
/* -------------------------------------------------------------------------- */

export interface RiskSignal {
  code: string;
  label: string;
  weight: number;
  detail?: string;
}

export interface ManagedOverwrite {
  channelId: string;
  channelName: string;
  /** Role ID, or the guild ID for the @everyone role. */
  targetId: string;
  targetType: "role" | "member";
  targetLabel: string;
  applied: { allow: string[]; deny: string[] };
  previous: { exists: boolean; allow: string[]; deny: string[] };
  appliedAt: string;
}

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const verificationStatusEnum = pgEnum("verification_status", [
  "pending",
  "verified",
  "failed",
  "quarantined",
  "released",
  "expired",
  "staff_review",
]);

export const verificationSessionStatusEnum = pgEnum("verification_session_status", [
  "pending",
  "oauth_completed",
  "completed",
  "expired",
  "revoked",
]);

export const securitySeverityEnum = pgEnum("security_severity", ["low", "medium", "high", "critical"]);

export const quarantineStatusEnum = pgEnum("quarantine_status", ["active", "released", "expired"]);

export const raidTypeEnum = pgEnum("raid_type", [
  "join_flood",
  "mass_leave",
  "mass_ban",
  "mass_kick",
  "spam_wave",
  "suspicious_admin",
  "other",
]);

export const raidStatusEnum = pgEnum("raid_status", ["active", "mitigated", "resolved"]);

export const lockdownStatusEnum = pgEnum("lockdown_status", ["active", "released"]);

/* -------------------------------------------------------------------------- */
/* Verification                                                                */
/* -------------------------------------------------------------------------- */

/** Current verification state per member (one row per Discord account). */
export const memberVerification = pgTable(
  "member_verification",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    discordId: text("discord_id").notNull(),
    status: verificationStatusEnum("status").notNull().default("pending"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull(),
    accountCreatedAt: timestamp("account_created_at", { withTimezone: true }).notNull(),
    accountAgeHours: integer("account_age_hours").notNull(),
    initialRiskScore: integer("initial_risk_score").notNull().default(0),
    finalRiskScore: integer("final_risk_score"),
    riskAction: text("risk_action"),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verifiedRoleGranted: boolean("verified_role_granted").notNull().default(false),
    verificationMethod: text("verification_method"),
    decisionReason: text("decision_reason"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("member_verification_discord_uniq").on(table.tenantId, table.discordId),
    index("member_verification_status_idx").on(table.status),
    index("member_verification_tenant_idx").on(table.tenantId, table.status),
  ],
);

/** A single verification link sent to a member. Tokens are stored hashed. */
export const verificationSessions = pgTable(
  "verification_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    verificationId: uuid("verification_id")
      .notNull()
      .references(() => memberVerification.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    status: verificationSessionStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    oauthCompletedAt: timestamp("oauth_completed_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("verification_sessions_discord_idx").on(table.discordId, table.status),
    index("verification_sessions_expires_idx").on(table.expiresAt),
  ],
);

/**
 * One row per CAPTCHA submission. The unique index on the token hash is the
 * replay-protection guarantee: a Turnstile token can be accepted once.
 */
export const verificationAttempts = pgTable(
  "verification_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => verificationSessions.id, { onDelete: "cascade" }),
    discordId: text("discord_id").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    turnstileTokenHash: text("turnstile_token_hash").notNull().unique(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    turnstileSuccess: boolean("turnstile_success").notNull(),
    errorCodes: jsonb("error_codes").$type<string[]>().notNull().default([]),
    hostname: text("hostname"),
    action: text("action"),
    cdata: text("cdata"),
    challengeTs: timestamp("challenge_ts", { withTimezone: true }),
    outcome: text("outcome").notNull(),
    riskScore: integer("risk_score"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("verification_attempts_session_idx").on(table.sessionId),
    index("verification_attempts_discord_idx").on(table.discordId, table.createdAt),
  ],
);

/* -------------------------------------------------------------------------- */
/* Risk                                                                        */
/* -------------------------------------------------------------------------- */

export const riskAssessments = pgTable(
  "risk_assessments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    context: text("context").notNull(),
    score: integer("score").notNull(),
    signals: jsonb("signals").$type<RiskSignal[]>().notNull(),
    action: text("action").notNull(),
    policyVersion: text("policy_version").notNull(),
    reviewOutcome: text("review_outcome"),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("risk_assessments_discord_idx").on(table.discordId, table.createdAt),
    index("risk_assessments_created_idx").on(table.createdAt),
  ],
);

export const securityEvents = pgTable(
  "security_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    type: text("type").notNull(),
    severity: securitySeverityEnum("severity").notNull(),
    discordId: text("discord_id"),
    actorId: text("actor_id"),
    channelId: text("channel_id"),
    description: text("description").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("security_events_type_idx").on(table.type, table.createdAt),
    index("security_events_discord_idx").on(table.discordId, table.createdAt),
    index("security_events_severity_idx").on(table.severity, table.createdAt),
    index("security_events_created_idx").on(table.createdAt),
  ],
);

export const quarantineRecords = pgTable(
  "quarantine_records",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    discordId: text("discord_id").notNull(),
    reason: text("reason").notNull(),
    riskAssessmentId: uuid("risk_assessment_id").references(() => riskAssessments.id, {
      onDelete: "set null",
    }),
    status: quarantineStatusEnum("status").notNull().default("active"),
    quarantinedBy: text("quarantined_by").notNull(),
    quarantinedAt: timestamp("quarantined_at", { withTimezone: true }).notNull().defaultNow(),
    releasedBy: text("released_by"),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releaseReason: text("release_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("quarantine_active_uniq")
      .on(table.tenantId, table.discordId)
      .where(sql`${table.status} = 'active'`),
    index("quarantine_status_idx").on(table.status),
  ],
);

/* -------------------------------------------------------------------------- */
/* Raids and lockdown                                                          */
/* -------------------------------------------------------------------------- */

export const raidIncidents = pgTable(
  "raid_incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    type: raidTypeEnum("type").notNull(),
    status: raidStatusEnum("status").notNull().default("active"),
    severity: securitySeverityEnum("severity").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    detectedBy: text("detected_by").notNull(),
    metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull().default({}),
    actionsTaken: jsonb("actions_taken").$type<string[]>().notNull().default([]),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("raid_incidents_status_idx").on(table.status, table.startedAt)],
);

/**
 * A lockdown activation. `overwrites` is the explicit managed-overwrite
 * record: every overwrite the application created, together with the value
 * that existed before. Unlocking restores only these entries.
 */
export const lockdownSnapshots = pgTable(
  "lockdown_snapshots",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    guildId: text("guild_id").notNull(),
    raidIncidentId: uuid("raid_incident_id").references(() => raidIncidents.id, { onDelete: "set null" }),
    status: lockdownStatusEnum("status").notNull().default("active"),
    reason: text("reason").notNull(),
    triggeredBy: text("triggered_by").notNull(),
    triggeredAt: timestamp("triggered_at", { withTimezone: true }).notNull().defaultNow(),
    releasedBy: text("released_by"),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    releaseNotes: text("release_notes"),
    overwrites: jsonb("overwrites").$type<ManagedOverwrite[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("lockdown_active_uniq")
      .on(table.guildId)
      .where(sql`${table.status} = 'active'`),
    index("lockdown_status_idx").on(table.status, table.triggeredAt),
  ],
);
