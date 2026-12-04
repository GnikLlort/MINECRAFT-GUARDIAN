import { and, count, desc, eq, gte, ilike, lte, type SQL } from "drizzle-orm";
import { redactSecrets } from "@guardian/shared";
import type { Database, DbExecutor } from "../client.js";
import { auditLogs } from "../schema/admin.js";
import { currentTenantId, isPlatformScope } from "../tenant-scope.js";

export type AuditActorType = "discord_user" | "system" | "console" | "anonymous";
export type AuditResult = "success" | "failure";

export interface AuditEventInput {
  actorId: string;
  actorType: AuditActorType;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  result: AuditResult;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AuditLogFilters {
  actorId?: string;
  action?: string;
  targetType?: string;
  targetId?: string;
  result?: AuditResult;
  from?: Date;
  to?: Date;
  page: number;
  pageSize: number;
}

/**
 * Appends an audit event. Metadata is deep-redacted before it is written, so
 * tokens, secrets and CAPTCHA values can never enter the audit trail.
 */
export async function writeAuditLog(db: DbExecutor, event: AuditEventInput): Promise<void> {
  await db.insert(auditLogs).values({
    // The active tenant scope is the only source; platform actions stay NULL.
    tenantId: isPlatformScope() ? null : currentTenantId(),
    actorId: event.actorId,
    actorType: event.actorType,
    action: event.action,
    targetType: event.targetType ?? null,
    targetId: event.targetId ?? null,
    result: event.result,
    metadata: (redactSecrets(event.metadata ?? {}) as Record<string, unknown>) ?? {},
    ipAddress: event.ipAddress ?? null,
    userAgent: event.userAgent ?? null,
  });
}

export async function listAuditLogs(
  db: DbExecutor,
  filters: AuditLogFilters,
): Promise<{ items: (typeof auditLogs.$inferSelect)[]; total: number }> {
  const conditions: SQL[] = [];
  // A tenant-scoped read never sees platform events or another tenant's log.
  const scopedTenantId = isPlatformScope() ? null : currentTenantId();
  if (scopedTenantId) conditions.push(eq(auditLogs.tenantId, scopedTenantId));
  if (filters.actorId) conditions.push(eq(auditLogs.actorId, filters.actorId));
  if (filters.action) conditions.push(ilike(auditLogs.action, `%${filters.action}%`));
  if (filters.targetType) conditions.push(eq(auditLogs.targetType, filters.targetType));
  if (filters.targetId) conditions.push(eq(auditLogs.targetId, filters.targetId));
  if (filters.result) conditions.push(eq(auditLogs.result, filters.result));
  if (filters.from) conditions.push(gte(auditLogs.createdAt, filters.from));
  if (filters.to) conditions.push(lte(auditLogs.createdAt, filters.to));
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(auditLogs)
      .where(where)
      .orderBy(desc(auditLogs.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    (db as Database).select({ value: count() }).from(auditLogs).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function listAuditLogsForTarget(
  db: DbExecutor,
  targetType: string,
  targetId: string,
  limit = 50,
): Promise<(typeof auditLogs.$inferSelect)[]> {
  const scopedTenantId = isPlatformScope() ? null : currentTenantId();
  return db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.targetType, targetType),
        eq(auditLogs.targetId, targetId),
        scopedTenantId ? eq(auditLogs.tenantId, scopedTenantId) : undefined,
      ),
    )
    .orderBy(desc(auditLogs.createdAt))
    .limit(limit);
}
