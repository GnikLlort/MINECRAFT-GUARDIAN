import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { optionalTenantRef, unlinkedTenantRef } from "./tenant.js";

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const auditActorTypeEnum = pgEnum("audit_actor_type", [
  "discord_user",
  "system",
  "console",
  "anonymous",
]);

export const auditResultEnum = pgEnum("audit_result", ["success", "failure"]);

export const backupStatusEnum = pgEnum("backup_status", [
  "in_progress",
  "completed",
  "failed",
  "verified",
  "deleted",
]);

export const healthStatusEnum = pgEnum("health_status", ["healthy", "degraded", "down"]);

export const deliveryStatusEnum = pgEnum("delivery_status", ["pending", "sent", "failed", "skipped"]);

export const approvalStatusEnum = pgEnum("approval_status", ["pending", "approved", "denied", "expired"]);

/* -------------------------------------------------------------------------- */
/* Audit log (append-only; enforced by a database trigger)                     */
/* -------------------------------------------------------------------------- */

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** NULL means a platform-level event; never written for tenant actions. */
    tenantId: unlinkedTenantRef(),
    actorId: text("actor_id").notNull(),
    actorType: auditActorTypeEnum("actor_type").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    result: auditResultEnum("result").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("audit_logs_created_idx").on(table.createdAt),
    index("audit_logs_tenant_idx").on(table.tenantId, table.createdAt),
    index("audit_logs_actor_idx").on(table.actorId, table.createdAt),
    index("audit_logs_action_idx").on(table.action, table.createdAt),
    index("audit_logs_target_idx").on(table.targetType, table.targetId),
  ],
);

/* -------------------------------------------------------------------------- */
/* Jobs, backups, health, notifications, approvals                             */
/* -------------------------------------------------------------------------- */

/** Mirror of the pg-boss schedules so the dashboard can show job status. */
export const scheduledJobs = pgTable("scheduled_jobs", {
  id: uuid("id").defaultRandom().primaryKey(),
  tenantId: optionalTenantRef(),
  queue: text("queue").notNull(),
  jobKey: text("job_key").notNull().unique(),
  cron: text("cron").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastStatus: text("last_status"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backups = pgTable(
  "backups",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    filename: text("filename").notNull().unique(),
    storagePath: text("storage_path").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    checksumSha256: text("checksum_sha256").notNull().default(""),
    encrypted: boolean("encrypted").notNull().default(true),
    encryptionAlgorithm: text("encryption_algorithm").notNull().default("aes-256-gcm"),
    status: backupStatusEnum("status").notNull().default("in_progress"),
    triggeredBy: text("triggered_by").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    verificationResult: text("verification_result"),
    retentionExpiresAt: timestamp("retention_expires_at", { withTimezone: true }),
    errorMessage: text("error_message"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("backups_status_idx").on(table.status, table.createdAt)],
);

/** Current health of each component; one row per component, upserted. */
export const systemHealth = pgTable("system_health", {
  component: text("component").primaryKey(),
  status: healthStatusEnum("status").notNull(),
  message: text("message"),
  metrics: jsonb("metrics").$type<Record<string, unknown>>().notNull().default({}),
  lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Notification outbox. The unique `dedupeKey` is what prevents duplicate
 * outage / recovery / raid alerts even when a job runs more than once.
 */
export const notificationDeliveries = pgTable(
  "notification_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: optionalTenantRef(),
    dedupeKey: text("dedupe_key").notNull().unique(),
    kind: text("kind").notNull(),
    /** Catalog category the notification was routed for; null on legacy rows. */
    category: text("category"),
    /** What the notification is about, for example a server or case number. */
    subject: text("subject"),
    /** Null only on rows that were skipped because there was no destination. */
    channelId: text("channel_id"),
    /** Message payload, kept so a failed delivery can be retried. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    status: deliveryStatusEnum("status").notNull().default("pending"),
    messageId: text("message_id"),
    errorMessage: text("error_message"),
    attempts: integer("attempts").notNull().default(0),
    /** Attempt budget for this row; set from the configured retry limit. */
    maxAttempts: integer("max_attempts").notNull().default(5),
    /** Earliest time the next automatic retry may run (exponential backoff). */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    /** Lease held while a process is delivering the row, so two never do. */
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("notification_deliveries_status_idx").on(table.status, table.createdAt),
    index("notification_deliveries_tenant_idx").on(table.tenantId, table.status, table.createdAt),
    index("notification_deliveries_due_idx").on(table.status, table.nextAttemptAt),
    index("notification_deliveries_category_idx").on(table.category, table.createdAt),
  ],
);

/**
 * Optional second-person approval for especially destructive operations.
 */
export const destructiveActionApprovals = pgTable(
  "destructive_action_approvals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: optionalTenantRef(),
    action: text("action").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    requestedBy: text("requested_by").notNull(),
    approvedBy: text("approved_by"),
    status: approvalStatusEnum("status").notNull().default("pending"),
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [index("destructive_action_approvals_status_idx").on(table.status, table.createdAt)],
);
