import { sql } from "drizzle-orm";
import { tenantRef } from "./tenant.js";
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/* -------------------------------------------------------------------------- */
/* Enums                                                                       */
/* -------------------------------------------------------------------------- */

export const serverEditionEnum = pgEnum("server_edition", ["java", "bedrock"]);

/**
 * Status-query transport.
 * - tcp: Java Edition Server List Ping
 * - raknet: Bedrock unconnected ping over UDP (legacy)
 * - nethernet: Bedrock NetherNet HTTP capability check (current)
 * - auto: Bedrock only; probes nethernet and raknet concurrently
 */
export const serverTransportEnum = pgEnum("server_transport", ["auto", "tcp", "raknet", "nethernet"]);

export const serverStatusEnum = pgEnum("server_status", ["unknown", "online", "offline"]);

export const incidentStatusEnum = pgEnum("incident_status", ["open", "resolved"]);

export const aggregateGranularityEnum = pgEnum("aggregate_granularity", [
  "hourly",
  "daily",
  "weekly",
  "monthly",
]);

/* -------------------------------------------------------------------------- */
/* Servers                                                                     */
/* -------------------------------------------------------------------------- */

export const minecraftServers = pgTable(
  "minecraft_servers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    name: text("name").notNull(),
    edition: serverEditionEnum("edition").notNull(),
    address: text("address").notNull(),
    port: integer("port").notNull(),
    transport: serverTransportEnum("transport").notNull().default("auto"),
    enabled: boolean("enabled").notNull().default(true),
    pollingIntervalSeconds: integer("polling_interval_seconds").notNull().default(60),
    timeoutMs: integer("timeout_ms").notNull().default(5000),
    failuresBeforeOffline: integer("failures_before_offline").notNull().default(2),
    successesBeforeOnline: integer("successes_before_online").notNull().default(1),
    /**
     * Legacy single destination. Kept for existing rows; new code reads the
     * per-event columns below and only falls back to this one.
     */
    notificationChannelId: text("notification_channel_id"),
    notifyOnOffline: boolean("notify_on_offline").notNull().default(true),
    notifyOnRecovery: boolean("notify_on_recovery").notNull().default(true),
    /** Per-event destinations; null means "use the guild-wide default". */
    offlineChannelId: text("offline_channel_id"),
    recoveryChannelId: text("recovery_channel_id"),
    errorChannelId: text("error_channel_id"),
    maintenanceChannelId: text("maintenance_channel_id"),
    notifyOnError: boolean("notify_on_error").notNull().default(true),
    notifyOnMaintenance: boolean("notify_on_maintenance").notNull().default(true),
    notifyOnStatusUpdate: boolean("notify_on_status_update").notNull().default(false),
    status: serverStatusEnum("status").notNull().default("unknown"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    consecutiveSuccesses: integer("consecutive_successes").notNull().default(0),
    lastCheckAt: timestamp("last_check_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    lastLatencyMs: integer("last_latency_ms"),
    lastPlayersOnline: integer("last_players_online"),
    lastPlayersMax: integer("last_players_max"),
    lastVersion: text("last_version"),
    lastProtocol: integer("last_protocol"),
    lastMotd: text("last_motd"),
    lastFavicon: text("last_favicon"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    /** Denormalised pointer to the open incident (no FK to avoid a cycle). */
    currentIncidentId: uuid("current_incident_id"),
    maintenanceMode: boolean("maintenance_mode").notNull().default(false),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => [
    unique("minecraft_servers_tenant_id_id_uniq").on(table.tenantId, table.id),
    uniqueIndex("minecraft_servers_name_uniq")
      .on(table.tenantId, table.name)
      .where(sql`${table.deletedAt} IS NULL`),
    index("minecraft_servers_enabled_idx").on(table.tenantId, table.enabled, table.status),
  ],
);

/* -------------------------------------------------------------------------- */
/* Checks, incidents, maintenance                                              */
/* -------------------------------------------------------------------------- */

export const serverChecks = pgTable(
  "server_checks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    serverId: uuid("server_id").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
    online: boolean("online").notNull(),
    latencyMs: integer("latency_ms"),
    playersOnline: integer("players_online"),
    playersMax: integer("players_max"),
    version: text("version"),
    protocol: integer("protocol"),
    motd: text("motd"),
    favicon: text("favicon"),
    transportUsed: text("transport_used"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
  },
  (table) => [
    foreignKey({
      name: "server_checks_server_tenant_fk",
      columns: [table.tenantId, table.serverId],
      foreignColumns: [minecraftServers.tenantId, minecraftServers.id],
    }).onDelete("cascade"),
    index("server_checks_server_idx").on(table.serverId, table.checkedAt),
    index("server_checks_checked_idx").on(table.checkedAt),
  ],
);

export const serverIncidents = pgTable(
  "server_incidents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    serverId: uuid("server_id").notNull(),
    status: incidentStatusEnum("status").notNull().default("open"),
    /** First failed check of the streak. */
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** When the failure threshold was reached and the incident was opened. */
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull(),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastKnownPlayers: integer("last_known_players"),
    failureReason: text("failure_reason"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    durationSeconds: integer("duration_seconds"),
    maintenanceSuppressed: boolean("maintenance_suppressed").notNull().default(false),
    /** Unique keys guarantee at most one offline / recovery notification per incident. */
    offlineNotificationKey: text("offline_notification_key").unique(),
    recoveryNotificationKey: text("recovery_notification_key").unique(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "server_incidents_server_tenant_fk",
      columns: [table.tenantId, table.serverId],
      foreignColumns: [minecraftServers.tenantId, minecraftServers.id],
    }).onDelete("cascade"),
    uniqueIndex("server_incidents_open_uniq")
      .on(table.serverId)
      .where(sql`${table.status} = 'open'`),
    index("server_incidents_server_idx").on(table.serverId, table.startedAt),
  ],
);

export const maintenanceWindows = pgTable(
  "maintenance_windows",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    serverId: uuid("server_id").notNull(),
    title: text("title").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    suppressNotifications: boolean("suppress_notifications").notNull().default(true),
    /** Set once the "maintenance started" / "maintenance ended" notice was queued. */
    startedNotifiedAt: timestamp("started_notified_at", { withTimezone: true }),
    endedNotifiedAt: timestamp("ended_notified_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "maintenance_windows_server_tenant_fk",
      columns: [table.tenantId, table.serverId],
      foreignColumns: [minecraftServers.tenantId, minecraftServers.id],
    }).onDelete("cascade"),
    index("maintenance_windows_server_idx").on(table.serverId, table.startsAt, table.endsAt),
  ],
);

/**
 * Channel routing for notifications. `targetId` is optional; when null the
 * row is the default for that `targetType`.
 */
export const notificationConfig = pgTable(
  "notification_config",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    targetType: text("target_type").notNull(),
    targetId: uuid("target_id"),
    channelId: text("channel_id").notNull(),
    eventTypes: jsonb("event_types").$type<string[]>().notNull().default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("notification_config_default_uniq")
      .on(table.tenantId, table.targetType)
      .where(sql`${table.targetId} IS NULL`),
    uniqueIndex("notification_config_target_uniq")
      .on(table.tenantId, table.targetType, table.targetId)
      .where(sql`${table.targetId} IS NOT NULL`),
  ],
);

export const uptimeAggregates = pgTable(
  "uptime_aggregates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    tenantId: tenantRef(),
    serverId: uuid("server_id").notNull(),
    granularity: aggregateGranularityEnum("granularity").notNull(),
    bucketStart: timestamp("bucket_start", { withTimezone: true }).notNull(),
    totalChecks: integer("total_checks").notNull(),
    successfulChecks: integer("successful_checks").notNull(),
    uptimePercent: numeric("uptime_percent", { precision: 5, scale: 2, mode: "number" }).notNull(),
    avgLatencyMs: integer("avg_latency_ms"),
    minLatencyMs: integer("min_latency_ms"),
    maxLatencyMs: integer("max_latency_ms"),
    maxPlayers: integer("max_players"),
    downtimeSeconds: integer("downtime_seconds").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "uptime_aggregates_server_tenant_fk",
      columns: [table.tenantId, table.serverId],
      foreignColumns: [minecraftServers.tenantId, minecraftServers.id],
    }).onDelete("cascade"),
    uniqueIndex("uptime_aggregates_uniq").on(table.serverId, table.granularity, table.bucketStart),
    index("uptime_aggregates_lookup_idx").on(table.serverId, table.granularity, table.bucketStart),
  ],
);
