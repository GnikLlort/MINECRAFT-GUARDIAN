import { and, asc, count, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import {
  appeals,
  auditLogs,
  economyAccounts,
  economyTransactions,
  giveaways,
  levelProfiles,
  lockdownSnapshots,
  memberVerification,
  minecraftServers,
  moderationCases,
  notificationDeliveries,
  pollVotes,
  punishments,
  quarantineRecords,
  raidIncidents,
  riskAssessments,
  securityEvents,
  serverIncidents,
  suggestions,
  tickets,
  uptimeAggregates,
  verificationSessions,
  warnings,
  type Database,
} from "@guardian/database";
import { ValidationError } from "@guardian/shared";

export type Granularity = "hour" | "day" | "week";

export interface TimeRange {
  from: Date;
  to: Date;
}

export interface RangeInput {
  from?: Date | string;
  to?: Date | string;
  /** Shorthand for "the last N days" when `from` is not given. */
  days?: number;
}

export interface NamedCount {
  key: string;
  count: number;
}

export interface SeriesPoint {
  /** Start of the bucket, ISO 8601 in UTC. */
  bucket: string;
  value: number;
}

export interface OverviewMetrics {
  range: TimeRange;
  generatedAt: string;
  members: { known: number; verified: number; pending: number; quarantined: number };
  moderation: { cases: number; warnings: number; activePunishments: number; pendingAppeals: number };
  security: { verificationsCompleted: number; raids: number; activeLockdowns: number; highSeverityEvents: number };
  community: { ticketsOpened: number; openTickets: number; economyAccounts: number; economySupply: number };
  minecraft: { servers: number; online: number; offline: number; openIncidents: number };
  notifications: { sent: number; failed: number; pending: number };
}

export interface ModerationMetrics {
  range: TimeRange;
  cases: number;
  casesByAction: NamedCount[];
  casesBySource: NamedCount[];
  casesSeries: SeriesPoint[];
  warningsBySeverity: NamedCount[];
  activePunishmentsByType: NamedCount[];
  appeals: NamedCount[];
  topModerators: NamedCount[];
  topTargets: NamedCount[];
  /** Share of cases created by automod, 0..1. */
  automodShare: number;
}

export interface SecurityMetrics {
  range: TimeRange;
  verificationFunnel: { started: number; oauthCompleted: number; completed: number; expired: number; revoked: number };
  verificationByStatus: NamedCount[];
  riskBands: NamedCount[];
  eventsBySeverity: NamedCount[];
  eventsByType: NamedCount[];
  raidsByType: NamedCount[];
  activeQuarantines: number;
  activeLockdowns: number;
}

export interface CommunityMetrics {
  range: TimeRange;
  tickets: { opened: number; closed: number; openNow: number; byType: NamedCount[]; averageResolutionHours: number | null };
  economy: { accounts: number; supply: number; transactionsByType: NamedCount[]; volume: number };
  levels: { profiles: number; totalXp: number; averageLevel: number; highestLevel: number };
  engagement: { giveaways: number; pollVotes: number; suggestionsByStatus: NamedCount[] };
}

export interface ServerUptime {
  id: string;
  name: string;
  status: string;
  uptimePercent: number | null;
  averageLatencyMs: number | null;
  incidents: number;
  downtimeSeconds: number;
  lastCheckAt: string | null;
}

export interface MinecraftMetrics {
  range: TimeRange;
  servers: ServerUptime[];
  totals: { servers: number; online: number; offline: number; unknown: number; openIncidents: number; averageUptimePercent: number | null };
}

export interface ActivitySeries {
  granularity: Granularity;
  buckets: string[];
  series: { moderationCases: number[]; tickets: number[]; verifications: number[]; securityEvents: number[] };
}

export interface OperationsMetrics {
  range: TimeRange;
  notificationsByStatus: NamedCount[];
  auditActions: NamedCount[];
  auditFailures: number;
}

export interface AnalyticsOptions {
  now?: () => Date;
  /** How long a computed result is reused. Default 30 seconds. */
  cacheTtlMs?: number;
  /** Maximum number of cached results. Default 200. */
  cacheMaxEntries?: number;
}

const MAX_RANGE_DAYS = 366;
const GRANULARITIES: readonly Granularity[] = ["hour", "day", "week"];

function toDate(value: Date | string | undefined, label: string): Date {
  if (value === undefined) throw new ValidationError(`${label} is required`);
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new ValidationError(`${label} is not a valid date`);
  return date;
}

/**
 * Read-only reporting over the operational tables.
 *
 * Every method aggregates in the database and returns plain JSON, so the
 * dashboard and the API can render it without further computation. Nothing
 * here mutates state, and no per-member data is returned apart from the
 * top-N moderation lists that staff need.
 */
export class AnalyticsService {
  private readonly now: () => Date;
  private readonly cacheTtlMs: number;
  private readonly cacheMaxEntries: number;
  private readonly cache = new Map<string, { expiresAt: number; value: unknown }>();

  constructor(
    private readonly db: Database,
    options: AnalyticsOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.cacheTtlMs = options.cacheTtlMs ?? 30_000;
    this.cacheMaxEntries = options.cacheMaxEntries ?? 200;
  }

  /** Validates and normalises a time range. Defaults to the last 30 days. */
  resolveRange(input: RangeInput = {}): TimeRange {
    const to = input.to === undefined ? this.now() : toDate(input.to, "to");
    let from: Date;
    if (input.from !== undefined) {
      from = toDate(input.from, "from");
    } else {
      const days = input.days ?? 30;
      if (!Number.isInteger(days) || days < 1 || days > MAX_RANGE_DAYS) {
        throw new ValidationError(`days must be between 1 and ${MAX_RANGE_DAYS}`);
      }
      from = new Date(to.getTime() - days * 86_400_000);
    }
    if (from.getTime() >= to.getTime()) throw new ValidationError("from must be before to");
    if (to.getTime() - from.getTime() > MAX_RANGE_DAYS * 86_400_000) {
      throw new ValidationError(`The range cannot exceed ${MAX_RANGE_DAYS} days`);
    }
    return { from, to };
  }

  clearCache(): void {
    this.cache.clear();
  }

  /* ------------------------------ overview -------------------------------- */

  async overview(input: RangeInput = {}): Promise<OverviewMetrics> {
    const range = this.resolveRange(input);
    return this.cached("overview", range, async () => {
      const [
        members,
        verified,
        pending,
        quarantined,
        cases,
        warningCount,
        activePunishments,
        pendingAppeals,
        verificationsCompleted,
        raids,
        activeLockdowns,
        highSeverityEvents,
        ticketsOpened,
        openTickets,
        economy,
        servers,
        online,
        offline,
        openIncidents,
        notifications,
      ] = await Promise.all([
        this.count(memberVerification),
        this.count(memberVerification, eq(memberVerification.status, "verified")),
        this.count(memberVerification, eq(memberVerification.status, "pending")),
        this.count(quarantineRecords, eq(quarantineRecords.status, "active")),
        this.count(moderationCases, this.inRange(moderationCases.createdAt, range), this.notDeleted()),
        this.count(warnings, this.inRange(warnings.createdAt, range)),
        this.count(punishments, eq(punishments.status, "active")),
        this.count(appeals, eq(appeals.status, "pending")),
        this.count(verificationSessions, and(eq(verificationSessions.status, "completed"), this.inRange(verificationSessions.createdAt, range))),
        this.count(raidIncidents, this.inRange(raidIncidents.startedAt, range)),
        this.count(lockdownSnapshots, eq(lockdownSnapshots.status, "active")),
        this.count(securityEvents, and(this.inRange(securityEvents.createdAt, range), sql`${securityEvents.severity} IN ('high', 'critical')`)),
        this.count(tickets, this.inRange(tickets.createdAt, range)),
        this.count(tickets, sql`${tickets.status} IN ('open', 'claimed')`),
        this.db.select({ accounts: count(), supply: sql<number>`coalesce(sum(${economyAccounts.balance}), 0)::bigint` }).from(economyAccounts),
        this.count(minecraftServers, eq(minecraftServers.enabled, true)),
        this.count(minecraftServers, and(eq(minecraftServers.enabled, true), eq(minecraftServers.status, "online"))),
        this.count(minecraftServers, and(eq(minecraftServers.enabled, true), eq(minecraftServers.status, "offline"))),
        this.count(serverIncidents, eq(serverIncidents.status, "open")),
        this.groupCount(notificationDeliveries, notificationDeliveries.status, this.inRange(notificationDeliveries.createdAt, range)),
      ]);
      const notificationMap = new Map(notifications.map((row) => [row.key, row.count]));
      const economyRow = economy[0];
      return {
        range,
        generatedAt: this.now().toISOString(),
        members: { known: members, verified, pending, quarantined },
        moderation: { cases, warnings: warningCount, activePunishments, pendingAppeals },
        security: { verificationsCompleted, raids, activeLockdowns, highSeverityEvents },
        community: {
          ticketsOpened,
          openTickets,
          economyAccounts: economyRow?.accounts ?? 0,
          economySupply: Number(economyRow?.supply ?? 0),
        },
        minecraft: { servers, online, offline, openIncidents },
        notifications: {
          sent: notificationMap.get("sent") ?? 0,
          failed: notificationMap.get("failed") ?? 0,
          pending: notificationMap.get("pending") ?? 0,
        },
      };
    });
  }

  /* ----------------------------- moderation ------------------------------- */

  async moderation(input: RangeInput = {}): Promise<ModerationMetrics> {
    const range = this.resolveRange(input);
    return this.cached("moderation", range, async () => {
      const casesWhere = and(this.inRange(moderationCases.createdAt, range), this.notDeleted());
      const [total, byAction, bySource, series, bySeverity, activeByType, appealRows, moderators, targets] = await Promise.all([
        this.count(moderationCases, casesWhere),
        this.groupCount(moderationCases, moderationCases.action, casesWhere),
        this.groupCount(moderationCases, moderationCases.source, casesWhere),
        this.series(moderationCases.createdAt, range, "day", casesWhere),
        this.groupCount(warnings, warnings.severity, this.inRange(warnings.createdAt, range)),
        this.groupCount(punishments, punishments.type, eq(punishments.status, "active")),
        this.groupCount(appeals, appeals.status, this.inRange(appeals.createdAt, range)),
        this.groupCount(moderationCases, moderationCases.moderatorDiscordId, casesWhere, 10),
        this.groupCount(moderationCases, moderationCases.targetDiscordId, casesWhere, 10),
      ]);
      const automod = bySource.find((row) => row.key === "automod")?.count ?? 0;
      return {
        range,
        cases: total,
        casesByAction: byAction,
        casesBySource: bySource,
        casesSeries: series,
        warningsBySeverity: bySeverity,
        activePunishmentsByType: activeByType,
        appeals: appealRows,
        topModerators: moderators,
        topTargets: targets,
        automodShare: total === 0 ? 0 : automod / total,
      };
    });
  }

  /* ------------------------------ security -------------------------------- */

  async security(input: RangeInput = {}): Promise<SecurityMetrics> {
    const range = this.resolveRange(input);
    return this.cached("security", range, async () => {
      const sessionWhere = this.inRange(verificationSessions.createdAt, range);
      const eventWhere = this.inRange(securityEvents.createdAt, range);
      const [funnel, byStatus, bands, bySeverity, byType, raids, quarantines, lockdowns] = await Promise.all([
        this.groupCount(verificationSessions, verificationSessions.status, sessionWhere),
        this.groupCount(memberVerification, memberVerification.status, this.inRange(memberVerification.createdAt, range)),
        this.db
          .select({
            key: sql<string>`CASE
              WHEN ${riskAssessments.score} < 30 THEN 'normal'
              WHEN ${riskAssessments.score} < 50 THEN 'additional_checks'
              WHEN ${riskAssessments.score} < 70 THEN 'restricted'
              WHEN ${riskAssessments.score} < 90 THEN 'quarantine'
              ELSE 'containment' END`,
            count: count(),
          })
          .from(riskAssessments)
          .where(this.inRange(riskAssessments.createdAt, range))
          .groupBy(sql`1`)
          .orderBy(sql`min(${riskAssessments.score})`),
        this.groupCount(securityEvents, securityEvents.severity, eventWhere),
        this.groupCount(securityEvents, securityEvents.type, eventWhere, 15),
        this.groupCount(raidIncidents, raidIncidents.type, this.inRange(raidIncidents.startedAt, range)),
        this.count(quarantineRecords, eq(quarantineRecords.status, "active")),
        this.count(lockdownSnapshots, eq(lockdownSnapshots.status, "active")),
      ]);
      const funnelMap = new Map(funnel.map((row) => [row.key, row.count]));
      return {
        range,
        verificationFunnel: {
          started: funnel.reduce((sum, row) => sum + row.count, 0),
          oauthCompleted: funnelMap.get("oauth_completed") ?? 0,
          completed: funnelMap.get("completed") ?? 0,
          expired: funnelMap.get("expired") ?? 0,
          revoked: funnelMap.get("revoked") ?? 0,
        },
        verificationByStatus: byStatus,
        riskBands: bands.map((row) => ({ key: row.key, count: row.count })),
        eventsBySeverity: bySeverity,
        eventsByType: byType,
        raidsByType: raids,
        activeQuarantines: quarantines,
        activeLockdowns: lockdowns,
      };
    });
  }

  /* ------------------------------ community ------------------------------- */

  async community(input: RangeInput = {}): Promise<CommunityMetrics> {
    const range = this.resolveRange(input);
    return this.cached("community", range, async () => {
      const [
        opened,
        closed,
        openNow,
        ticketsByType,
        resolution,
        economy,
        transactions,
        levels,
        giveawayCount,
        votes,
        suggestionRows,
      ] = await Promise.all([
        this.count(tickets, this.inRange(tickets.createdAt, range)),
        this.count(tickets, and(eq(tickets.status, "closed"), this.inRange(tickets.closedAt, range))),
        this.count(tickets, sql`${tickets.status} IN ('open', 'claimed')`),
        this.groupCount(tickets, tickets.type, this.inRange(tickets.createdAt, range)),
        this.db
          .select({
            hours: sql<number>`coalesce(avg(extract(epoch FROM (${tickets.closedAt} - ${tickets.createdAt})) / 3600), 0)::float8`,
          })
          .from(tickets)
          .where(and(eq(tickets.status, "closed"), this.inRange(tickets.closedAt, range))),
        this.db.select({ accounts: count(), supply: sql<number>`coalesce(sum(${economyAccounts.balance}), 0)::bigint` }).from(economyAccounts),
        this.db
          .select({ key: economyTransactions.type, count: count(), volume: sql<number>`coalesce(sum(abs(${economyTransactions.amount})), 0)::bigint` })
          .from(economyTransactions)
          .where(this.inRange(economyTransactions.createdAt, range))
          .groupBy(economyTransactions.type),
        this.db
          .select({
            profiles: count(),
            totalXp: sql<number>`coalesce(sum(${levelProfiles.xp}), 0)::bigint`,
            averageLevel: sql<number>`coalesce(avg(${levelProfiles.level}), 0)::float8`,
            highestLevel: sql<number>`coalesce(max(${levelProfiles.level}), 0)::int`,
          })
          .from(levelProfiles),
        this.count(giveaways, this.inRange(giveaways.createdAt, range)),
        this.count(pollVotes),
        this.groupCount(suggestions, suggestions.status, this.inRange(suggestions.createdAt, range)),
      ]);
      const economyRow = economy[0];
      const levelRow = levels[0];
      return {
        range,
        tickets: {
          opened,
          closed,
          openNow,
          byType: ticketsByType,
          averageResolutionHours: closed === 0 ? null : Number((resolution[0]?.hours ?? 0).toFixed(2)),
        },
        economy: {
          accounts: economyRow?.accounts ?? 0,
          supply: Number(economyRow?.supply ?? 0),
          transactionsByType: transactions.map((row) => ({ key: row.key, count: row.count })),
          volume: transactions.reduce((sum, row) => sum + Number(row.volume), 0),
        },
        levels: {
          profiles: levelRow?.profiles ?? 0,
          totalXp: Number(levelRow?.totalXp ?? 0),
          averageLevel: Number((levelRow?.averageLevel ?? 0).toFixed(2)),
          highestLevel: levelRow?.highestLevel ?? 0,
        },
        engagement: { giveaways: giveawayCount, pollVotes: votes, suggestionsByStatus: suggestionRows },
      };
    });
  }

  /* ------------------------------ minecraft ------------------------------- */

  async minecraft(input: RangeInput = {}): Promise<MinecraftMetrics> {
    const range = this.resolveRange(input);
    return this.cached("minecraft", range, async () => {
      const servers = await this.db.select().from(minecraftServers).where(eq(minecraftServers.enabled, true));
      const [uptime, incidents, open] = await Promise.all([
        this.db
          .select({
            serverId: uptimeAggregates.serverId,
            total: sql<number>`coalesce(sum(${uptimeAggregates.totalChecks}), 0)::bigint`,
            successful: sql<number>`coalesce(sum(${uptimeAggregates.successfulChecks}), 0)::bigint`,
            latency: sql<number | null>`avg(${uptimeAggregates.avgLatencyMs})::float8`,
            downtime: sql<number>`coalesce(sum(${uptimeAggregates.downtimeSeconds}), 0)::bigint`,
          })
          .from(uptimeAggregates)
          .where(and(eq(uptimeAggregates.granularity, "daily"), this.inRange(uptimeAggregates.bucketStart, range)))
          .groupBy(uptimeAggregates.serverId),
        this.db
          .select({ serverId: serverIncidents.serverId, count: count() })
          .from(serverIncidents)
          .where(this.inRange(serverIncidents.startedAt, range))
          .groupBy(serverIncidents.serverId),
        this.count(serverIncidents, eq(serverIncidents.status, "open")),
      ]);
      const uptimeByServer = new Map(uptime.map((row) => [row.serverId, row]));
      const incidentsByServer = new Map(incidents.map((row) => [row.serverId, row.count]));

      const rows: ServerUptime[] = servers.map((server) => {
        const aggregate = uptimeByServer.get(server.id);
        const total = Number(aggregate?.total ?? 0);
        const successful = Number(aggregate?.successful ?? 0);
        return {
          id: server.id,
          name: server.name,
          status: server.status,
          uptimePercent: total === 0 ? null : Number(((successful / total) * 100).toFixed(2)),
          averageLatencyMs: aggregate?.latency == null ? null : Math.round(Number(aggregate.latency)),
          incidents: incidentsByServer.get(server.id) ?? 0,
          downtimeSeconds: Number(aggregate?.downtime ?? 0),
          lastCheckAt: server.lastCheckAt?.toISOString() ?? null,
        };
      });
      const withUptime = rows.filter((row) => row.uptimePercent !== null);
      return {
        range,
        servers: rows,
        totals: {
          servers: rows.length,
          online: rows.filter((row) => row.status === "online").length,
          offline: rows.filter((row) => row.status === "offline").length,
          unknown: rows.filter((row) => row.status === "unknown").length,
          openIncidents: open,
          averageUptimePercent:
            withUptime.length === 0
              ? null
              : Number((withUptime.reduce((sum, row) => sum + (row.uptimePercent ?? 0), 0) / withUptime.length).toFixed(2)),
        },
      };
    });
  }

  /* ------------------------------- activity ------------------------------- */

  /**
   * Bucketed counts for the main activity lines. Missing buckets are filled
   * with zero so the result can be charted directly.
   */
  async activity(input: RangeInput = {}, granularity: Granularity = "day"): Promise<ActivitySeries> {
    if (!GRANULARITIES.includes(granularity)) throw new ValidationError("granularity must be hour, day or week");
    const range = this.resolveRange(input);
    return this.cached(`activity:${granularity}`, range, async () => {
      const [cases, ticketRows, verifications, events] = await Promise.all([
        this.series(moderationCases.createdAt, range, granularity, this.notDeleted()),
        this.series(tickets.createdAt, range, granularity),
        this.series(memberVerification.createdAt, range, granularity),
        this.series(securityEvents.createdAt, range, granularity),
      ]);
      const buckets = bucketStarts(range, granularity);
      return {
        granularity,
        buckets,
        series: {
          moderationCases: align(cases, buckets),
          tickets: align(ticketRows, buckets),
          verifications: align(verifications, buckets),
          securityEvents: align(events, buckets),
        },
      };
    });
  }

  /* ------------------------------ operations ------------------------------ */

  async operations(input: RangeInput = {}): Promise<OperationsMetrics> {
    const range = this.resolveRange(input);
    return this.cached("operations", range, async () => {
      const [notifications, actions, failures] = await Promise.all([
        this.groupCount(notificationDeliveries, notificationDeliveries.status, this.inRange(notificationDeliveries.createdAt, range)),
        this.groupCount(auditLogs, auditLogs.action, this.inRange(auditLogs.createdAt, range), 20),
        this.count(auditLogs, and(this.inRange(auditLogs.createdAt, range), eq(auditLogs.result, "failure"))),
      ]);
      return { range, notificationsByStatus: notifications, auditActions: actions, auditFailures: failures };
    });
  }

  /* ------------------------------- helpers -------------------------------- */

  private inRange(column: AnyPgColumn, range: TimeRange): SQL {
    return and(gte(column, range.from), lt(column, range.to)) ?? sql`true`;
  }

  private notDeleted(): SQL {
    return sql`${moderationCases.deletedAt} IS NULL`;
  }

  private async count(table: PgTable, ...conditions: (SQL | undefined)[]): Promise<number> {
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const rows = await this.db.select({ value: count() }).from(table).where(where);
    return Number(rows[0]?.value ?? 0);
  }

  private async groupCount(table: PgTable, column: AnyPgColumn, where: SQL | undefined, limit?: number): Promise<NamedCount[]> {
    const query = this.db
      .select({ key: column, count: count() })
      .from(table)
      .where(where)
      .groupBy(column)
      // Ties are broken by key so the order is stable between requests.
      .orderBy(sql`count(*) desc`, asc(column));
    const rows = limit === undefined ? await query : await query.limit(limit);
    return rows.map((row) => ({ key: String(row.key), count: Number(row.count) }));
  }

  private async series(
    column: AnyPgColumn,
    range: TimeRange,
    granularity: Granularity,
    ...conditions: (SQL | undefined)[]
  ): Promise<SeriesPoint[]> {
    // The granularity comes from a closed union, so inlining it is safe.
    const bucket = sql<Date>`date_trunc(${sql.raw(`'${granularity}'`)}, ${column})`;
    const where = and(this.inRange(column, range), ...conditions);
    const rows = await this.db
      .select({ bucket, value: count() })
      .from(column.table)
      .where(where)
      .groupBy(bucket)
      .orderBy(bucket);
    return rows.map((row) => ({ bucket: new Date(row.bucket).toISOString(), value: Number(row.value) }));
  }

  private async cached<T>(name: string, range: TimeRange, compute: () => Promise<T>): Promise<T> {
    // Quantise the bounds so a default "last N days" range hits the same
    // cache entry for the whole TTL instead of missing on every request.
    const quantum = Math.max(1_000, this.cacheTtlMs);
    const from = Math.floor(range.from.getTime() / quantum) * quantum;
    const to = Math.floor(range.to.getTime() / quantum) * quantum;
    const key = `${name}|${from}|${to}`;
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt > now) return hit.value as T;
    const value = await compute();
    if (this.cache.size >= this.cacheMaxEntries) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    this.cache.set(key, { expiresAt: now + this.cacheTtlMs, value });
    return value;
  }
}

/** Every bucket start between `from` and `to`, inclusive of the first partial bucket. */
export function bucketStarts(range: TimeRange, granularity: Granularity): string[] {
  const stepMs = granularity === "hour" ? 3_600_000 : granularity === "day" ? 86_400_000 : 7 * 86_400_000;
  const start = new Date(range.from);
  if (granularity === "week") {
    // date_trunc('week') starts on Monday 00:00 UTC.
    const day = start.getUTCDay();
    start.setUTCDate(start.getUTCDate() - ((day + 6) % 7));
    start.setUTCHours(0, 0, 0, 0);
  } else if (granularity === "day") {
    start.setUTCHours(0, 0, 0, 0);
  } else {
    start.setUTCMinutes(0, 0, 0);
  }
  const buckets: string[] = [];
  for (let time = start.getTime(); time < range.to.getTime(); time += stepMs) {
    buckets.push(new Date(time).toISOString());
  }
  return buckets;
}

function align(points: SeriesPoint[], buckets: string[]): number[] {
  const map = new Map(points.map((point) => [point.bucket, point.value]));
  return buckets.map((bucket) => map.get(bucket) ?? 0);
}
