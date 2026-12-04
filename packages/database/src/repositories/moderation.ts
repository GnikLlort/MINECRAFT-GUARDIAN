import { and, count, desc, eq, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../client.js";
import {
  appeals,
  automodRules,
  moderationCases,
  moderationEvidence,
  punishments,
  warnings,
  type CaseEvidence,
} from "../schema/moderation.js";
import { requireTenantId } from "../tenant-scope.js";

export type ModerationCaseRow = typeof moderationCases.$inferSelect;
export type WarningRow = typeof warnings.$inferSelect;
export type PunishmentRow = typeof punishments.$inferSelect;
export type AppealRow = typeof appeals.$inferSelect;
export type AutomodRuleRow = typeof automodRules.$inferSelect;
export type EvidenceRow = typeof moderationEvidence.$inferSelect;
export type CaseAction = ModerationCaseRow["action"];
export type CaseSource = ModerationCaseRow["source"];
export type AppealStatus = ModerationCaseRow["appealStatus"];

/* -------------------------------------------------------------------------- */
/* Cases                                                                       */
/* -------------------------------------------------------------------------- */

export interface CreateCaseInput {
  guildId: string;
  targetDiscordId: string;
  moderatorDiscordId: string;
  action: CaseAction;
  reason: string;
  durationSeconds?: number | null;
  expiresAt?: Date | null;
  source?: CaseSource;
  evidence?: CaseEvidence;
  relatedWarningIds?: string[];
  metadata?: Record<string, unknown>;
}

export async function createCase(db: DbExecutor, input: CreateCaseInput): Promise<ModerationCaseRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(moderationCases)
    .values({
      tenantId,
      guildId: input.guildId,
      targetDiscordId: input.targetDiscordId,
      moderatorDiscordId: input.moderatorDiscordId,
      action: input.action,
      reason: input.reason,
      durationSeconds: input.durationSeconds ?? null,
      expiresAt: input.expiresAt ?? null,
      source: input.source ?? "manual",
      evidence: input.evidence ?? {},
      relatedWarningIds: input.relatedWarningIds ?? [],
      metadata: input.metadata ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createCase returned no row");
  return row;
}

export async function getCaseById(db: Database, id: string): Promise<ModerationCaseRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.moderationCases.findFirst({
      where: and(eq(moderationCases.id, id), eq(moderationCases.tenantId, tenantId)),
    })) ?? null
  );
}

export async function getCaseByNumber(db: Database, caseNumber: number): Promise<ModerationCaseRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.moderationCases.findFirst({
      where: and(eq(moderationCases.caseNumber, caseNumber), eq(moderationCases.tenantId, tenantId)),
    })) ?? null
  );
}

export interface CaseFilters {
  targetDiscordId?: string;
  moderatorDiscordId?: string;
  action?: CaseAction;
  source?: CaseSource;
  appealStatus?: AppealStatus;
  includeDeleted?: boolean;
  page: number;
  pageSize: number;
}

export async function listCases(
  db: Database,
  filters: CaseFilters,
): Promise<{ items: ModerationCaseRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(moderationCases.tenantId, tenantId)];
  if (filters.targetDiscordId) conditions.push(eq(moderationCases.targetDiscordId, filters.targetDiscordId));
  if (filters.moderatorDiscordId) conditions.push(eq(moderationCases.moderatorDiscordId, filters.moderatorDiscordId));
  if (filters.action) conditions.push(eq(moderationCases.action, filters.action));
  if (filters.source) conditions.push(eq(moderationCases.source, filters.source));
  if (filters.appealStatus) conditions.push(eq(moderationCases.appealStatus, filters.appealStatus));
  if (!filters.includeDeleted) conditions.push(isNull(moderationCases.deletedAt));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(moderationCases)
      .where(where)
      .orderBy(desc(moderationCases.caseNumber))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(moderationCases).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function updateCase(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof moderationCases.$inferInsert>,
): Promise<ModerationCaseRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(moderationCases)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(moderationCases.id, id), eq(moderationCases.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function countCasesByAction(db: Database, since?: Date): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const where = since
    ? and(eq(moderationCases.tenantId, tenantId), sql`${moderationCases.createdAt} >= ${since}`)
    : eq(moderationCases.tenantId, tenantId);
  const rows = await db
    .select({ action: moderationCases.action, value: count() })
    .from(moderationCases)
    .where(where)
    .groupBy(moderationCases.action);
  return Object.fromEntries(rows.map((row) => [row.action, row.value]));
}

/* -------------------------------------------------------------------------- */
/* Warnings                                                                    */
/* -------------------------------------------------------------------------- */

export async function createWarning(
  db: DbExecutor,
  input: {
    caseId: string;
    targetDiscordId: string;
    moderatorDiscordId: string;
    reason: string;
    severity: WarningRow["severity"];
    points: number;
    expiresAt?: Date | null;
  },
): Promise<WarningRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(warnings)
    .values({ tenantId, ...input, expiresAt: input.expiresAt ?? null })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createWarning returned no row");
  return row;
}

export async function listActiveWarnings(db: Database, targetDiscordId: string, now = new Date()): Promise<WarningRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(warnings)
    .where(
      and(
        eq(warnings.tenantId, tenantId),
        eq(warnings.targetDiscordId, targetDiscordId),
        eq(warnings.active, true),
        sql`(${warnings.expiresAt} IS NULL OR ${warnings.expiresAt} > ${now})`,
      ),
    )
    .orderBy(desc(warnings.createdAt));
}

/** Sum of points from active, unexpired warnings. */
export async function sumActiveWarningPoints(db: Database, targetDiscordId: string, now = new Date()): Promise<number> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ value: sql<number>`coalesce(sum(${warnings.points}), 0)::int` })
    .from(warnings)
    .where(
      and(
        eq(warnings.tenantId, tenantId),
        eq(warnings.targetDiscordId, targetDiscordId),
        eq(warnings.active, true),
        sql`(${warnings.expiresAt} IS NULL OR ${warnings.expiresAt} > ${now})`,
      ),
    );
  return rows[0]?.value ?? 0;
}

export async function removeWarning(
  db: DbExecutor,
  id: string,
  input: { removedBy: string; reason: string },
): Promise<WarningRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(warnings)
    .set({ active: false, removedAt: new Date(), removedBy: input.removedBy, removalReason: input.reason })
    .where(and(eq(warnings.tenantId, tenantId), eq(warnings.id, id), eq(warnings.active, true)))
    .returning();
  return rows[0] ?? null;
}

/** Global retention sweep; expires warnings for every tenant. */
export async function expireWarnings(db: Database, now = new Date()): Promise<number> {
  const rows = await db
    .update(warnings)
    .set({ active: false })
    .where(and(eq(warnings.active, true), lte(warnings.expiresAt, now)))
    .returning({ id: warnings.id });
  return rows.length;
}

/* -------------------------------------------------------------------------- */
/* Punishments                                                                 */
/* -------------------------------------------------------------------------- */

export async function createPunishment(
  db: DbExecutor,
  input: {
    caseId: string;
    targetDiscordId: string;
    type: PunishmentRow["type"];
    expiresAt?: Date | null;
  },
): Promise<PunishmentRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(punishments)
    .values({ tenantId, ...input, expiresAt: input.expiresAt ?? null })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createPunishment returned no row");
  return row;
}

export async function getActivePunishment(
  db: Database,
  targetDiscordId: string,
  type: PunishmentRow["type"],
): Promise<PunishmentRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.punishments.findFirst({
      where: and(
        eq(punishments.tenantId, tenantId),
        eq(punishments.targetDiscordId, targetDiscordId),
        eq(punishments.type, type),
        eq(punishments.status, "active"),
      ),
      orderBy: [desc(punishments.startedAt)],
    })) ?? null
  );
}

export async function endPunishment(
  db: DbExecutor,
  id: string,
  input: { status: "expired" | "revoked" | "completed"; endReason: string },
): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(punishments)
    .set({ status: input.status, endedAt: new Date(), endReason: input.endReason })
    .where(
      and(
        eq(punishments.tenantId, tenantId),
        eq(punishments.id, id),
        eq(punishments.status, "active"),
      ),
    )
    .returning({ id: punishments.id });
  return rows.length > 0;
}

/** Global expiry sweep: returns due rows from every tenant with their tenant. */
export async function listDuePunishments(db: Database, now = new Date()): Promise<PunishmentRow[]> {
  return db
    .select()
    .from(punishments)
    .where(and(eq(punishments.status, "active"), lte(punishments.expiresAt, now)));
}

export async function countActivePunishments(db: Database): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ type: punishments.type, value: count() })
    .from(punishments)
    .where(and(eq(punishments.tenantId, tenantId), eq(punishments.status, "active")))
    .groupBy(punishments.type);
  return Object.fromEntries(rows.map((row) => [row.type, row.value]));
}

/* -------------------------------------------------------------------------- */
/* Appeals                                                                     */
/* -------------------------------------------------------------------------- */

export async function createAppeal(
  db: DbExecutor,
  input: { caseId: string; targetDiscordId: string; submittedBy: string; reason: string },
): Promise<AppealRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db.insert(appeals).values({ ...input, tenantId }).returning();
  const row = rows[0];
  if (!row) throw new Error("createAppeal returned no row");
  return row;
}

export async function getAppealById(db: Database, id: string): Promise<AppealRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.appeals.findFirst({
      where: and(eq(appeals.id, id), eq(appeals.tenantId, tenantId)),
    })) ?? null
  );
}

export async function getOpenAppealForCase(db: Database, caseId: string): Promise<AppealRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.appeals.findFirst({
      where: and(
        eq(appeals.tenantId, tenantId),
        eq(appeals.caseId, caseId),
        eq(appeals.status, "pending"),
      ),
    })) ?? null
  );
}

export async function listAppeals(
  db: Database,
  filters: { status?: AppealRow["status"]; targetDiscordId?: string; page: number; pageSize: number },
): Promise<{ items: AppealRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(appeals.tenantId, tenantId)];
  if (filters.status) conditions.push(eq(appeals.status, filters.status));
  if (filters.targetDiscordId) conditions.push(eq(appeals.targetDiscordId, filters.targetDiscordId));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(appeals)
      .where(where)
      .orderBy(desc(appeals.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(appeals).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function reviewAppeal(
  db: DbExecutor,
  id: string,
  input: { status: "approved" | "denied"; reviewedBy: string; reviewNotes: string },
): Promise<AppealRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(appeals)
    .set({ ...input, reviewedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(appeals.tenantId, tenantId), eq(appeals.id, id), eq(appeals.status, "pending")))
    .returning();
  return rows[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Automod rules                                                               */
/* -------------------------------------------------------------------------- */

export async function listAutomodRules(db: Database, guildId: string, enabledOnly = false): Promise<AutomodRuleRow[]> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(automodRules.tenantId, tenantId)];
  // The guild id is kept for call-site clarity; the tenant is authoritative.
  if (guildId) conditions.push(eq(automodRules.guildId, guildId));
  if (enabledOnly) conditions.push(eq(automodRules.enabled, true));
  return db
    .select()
    .from(automodRules)
    .where(and(...conditions))
    .orderBy(automodRules.name);
}

export async function getAutomodRule(db: Database, id: string): Promise<AutomodRuleRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.automodRules.findFirst({
      where: and(eq(automodRules.id, id), eq(automodRules.tenantId, tenantId)),
    })) ?? null
  );
}

export async function createAutomodRule(
  db: DbExecutor,
  input: {
    guildId: string;
    name: string;
    type: AutomodRuleRow["type"];
    enabled: boolean;
    config: Record<string, unknown>;
    action: AutomodRuleRow["action"];
    timeoutSeconds?: number | null;
  },
): Promise<AutomodRuleRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(automodRules)
    .values({ tenantId, ...input, timeoutSeconds: input.timeoutSeconds ?? null })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createAutomodRule returned no row");
  return row;
}

export async function updateAutomodRule(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof automodRules.$inferInsert>,
): Promise<AutomodRuleRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(automodRules)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(automodRules.id, id), eq(automodRules.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function deleteAutomodRule(db: DbExecutor, id: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(automodRules)
    .where(and(eq(automodRules.id, id), eq(automodRules.tenantId, tenantId)))
    .returning({ id: automodRules.id });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                    */
/* -------------------------------------------------------------------------- */

export async function createEvidence(
  db: DbExecutor,
  input: {
    caseId: string;
    type: string;
    channelId?: string | null;
    messageId?: string | null;
    authorId?: string | null;
    contentExcerpt?: string | null;
    attachmentUrl?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<EvidenceRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(moderationEvidence)
    .values({
      tenantId,
      caseId: input.caseId,
      type: input.type,
      channelId: input.channelId ?? null,
      messageId: input.messageId ?? null,
      authorId: input.authorId ?? null,
      contentExcerpt: input.contentExcerpt ?? null,
      attachmentUrl: input.attachmentUrl ?? null,
      metadata: input.metadata ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createEvidence returned no row");
  return row;
}

export async function listEvidence(db: Database, caseId: string): Promise<EvidenceRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(moderationEvidence)
    .where(and(eq(moderationEvidence.tenantId, tenantId), eq(moderationEvidence.caseId, caseId)));
}
