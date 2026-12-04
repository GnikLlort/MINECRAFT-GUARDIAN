import { and, count, desc, eq, gte, inArray, lte, sql, type SQL } from "drizzle-orm";
import type { DbExecutor } from "../client.js";
import {
  lockdownSnapshots,
  memberVerification,
  quarantineRecords,
  raidIncidents,
  riskAssessments,
  securityEvents,
  verificationAttempts,
  verificationSessions,
  type ManagedOverwrite,
  type RiskSignal,
} from "../schema/security.js";

/* -------------------------------------------------------------------------- */
/* Member verification                                                         */
/* -------------------------------------------------------------------------- */

export type MemberVerificationRow = typeof memberVerification.$inferSelect;
export type VerificationSessionRow = typeof verificationSessions.$inferSelect;
export type VerificationAttemptRow = typeof verificationAttempts.$inferSelect;
export type RiskAssessmentRow = typeof riskAssessments.$inferSelect;
export type SecurityEventRow = typeof securityEvents.$inferSelect;
export type QuarantineRow = typeof quarantineRecords.$inferSelect;
export type RaidIncidentRow = typeof raidIncidents.$inferSelect;
export type LockdownSnapshotRow = typeof lockdownSnapshots.$inferSelect;

export type VerificationStatus = MemberVerificationRow["status"];

export interface UpsertMemberVerificationInput {
  guildId: string;
  discordId: string;
  joinedAt: Date;
  accountCreatedAt: Date;
  accountAgeHours: number;
  initialRiskScore: number;
  status: VerificationStatus;
}

/**
 * Creates the verification record for a member, or resets it for a rejoin.
 * A previously verified member keeps `verified` only when `status` says so;
 * the caller decides based on policy.
 */
export async function upsertMemberVerification(
  db: DbExecutor,
  input: UpsertMemberVerificationInput,
): Promise<MemberVerificationRow> {
  const rows = await db
    .insert(memberVerification)
    .values({
      guildId: input.guildId,
      discordId: input.discordId,
      joinedAt: input.joinedAt,
      accountCreatedAt: input.accountCreatedAt,
      accountAgeHours: input.accountAgeHours,
      initialRiskScore: input.initialRiskScore,
      status: input.status,
      finalRiskScore: null,
      riskAction: null,
      verifiedAt: null,
      verifiedRoleGranted: false,
      verificationMethod: null,
      decisionReason: null,
      reviewedBy: null,
      reviewedAt: null,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: memberVerification.discordId,
      set: {
        joinedAt: input.joinedAt,
        accountCreatedAt: input.accountCreatedAt,
        accountAgeHours: input.accountAgeHours,
        initialRiskScore: input.initialRiskScore,
        status: input.status,
        finalRiskScore: null,
        riskAction: null,
        verifiedAt: null,
        verifiedRoleGranted: false,
        verificationMethod: null,
        decisionReason: null,
        reviewedBy: null,
        reviewedAt: null,
        updatedAt: new Date(),
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertMemberVerification returned no row");
  return row;
}

export async function getMemberVerification(
  db: DbExecutor,
  discordId: string,
): Promise<MemberVerificationRow | null> {
  return (await db.query.memberVerification.findFirst({ where: eq(memberVerification.discordId, discordId) })) ?? null;
}

export async function updateMemberVerification(
  db: DbExecutor,
  discordId: string,
  patch: Partial<typeof memberVerification.$inferInsert>,
): Promise<MemberVerificationRow | null> {
  const rows = await db
    .update(memberVerification)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(memberVerification.discordId, discordId))
    .returning();
  return rows[0] ?? null;
}

export async function listMemberVerifications(
  db: DbExecutor,
  filters: { status?: VerificationStatus; page: number; pageSize: number },
): Promise<{ items: MemberVerificationRow[]; total: number }> {
  const where = filters.status ? eq(memberVerification.status, filters.status) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(memberVerification)
      .where(where)
      .orderBy(desc(memberVerification.updatedAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(memberVerification).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function countVerificationsByStatus(db: DbExecutor): Promise<Record<string, number>> {
  const rows = await db
    .select({ status: memberVerification.status, value: count() })
    .from(memberVerification)
    .groupBy(memberVerification.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.value]));
}

/* -------------------------------------------------------------------------- */
/* Verification sessions and attempts                                          */
/* -------------------------------------------------------------------------- */

export interface CreateVerificationSessionInput {
  verificationId: string;
  discordId: string;
  tokenHash: string;
  maxAttempts: number;
  expiresAt: Date;
  ipAddress?: string | null;
  userAgent?: string | null;
}

/**
 * Creates a verification session. Any earlier unfinished session for the same
 * member is revoked first (partial unique index enforces one open session).
 */
export async function createVerificationSession(
  db: DbExecutor,
  input: CreateVerificationSessionInput,
): Promise<VerificationSessionRow> {
  await db
    .update(verificationSessions)
    .set({ status: "revoked" })
    .where(
      and(
        eq(verificationSessions.discordId, input.discordId),
        inArray(verificationSessions.status, ["pending", "oauth_completed"]),
      ),
    );
  const rows = await db
    .insert(verificationSessions)
    .values({
      verificationId: input.verificationId,
      discordId: input.discordId,
      tokenHash: input.tokenHash,
      maxAttempts: input.maxAttempts,
      expiresAt: input.expiresAt,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createVerificationSession returned no row");
  return row;
}

export async function getVerificationSessionByTokenHash(
  db: DbExecutor,
  tokenHash: string,
): Promise<VerificationSessionRow | null> {
  return (
    (await db.query.verificationSessions.findFirst({ where: eq(verificationSessions.tokenHash, tokenHash) })) ?? null
  );
}

export async function getVerificationSessionById(
  db: DbExecutor,
  id: string,
): Promise<VerificationSessionRow | null> {
  return (await db.query.verificationSessions.findFirst({ where: eq(verificationSessions.id, id) })) ?? null;
}

export async function updateVerificationSession(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof verificationSessions.$inferInsert>,
): Promise<VerificationSessionRow | null> {
  const rows = await db.update(verificationSessions).set(patch).where(eq(verificationSessions.id, id)).returning();
  return rows[0] ?? null;
}

/** Atomically increments the attempt counter and returns the new value. */
export async function incrementSessionAttempts(db: DbExecutor, id: string): Promise<number> {
  const rows = await db
    .update(verificationSessions)
    .set({ attempts: sql`${verificationSessions.attempts} + 1` })
    .where(eq(verificationSessions.id, id))
    .returning({ attempts: verificationSessions.attempts });
  return rows[0]?.attempts ?? 0;
}

export async function countSessionsStartedSince(db: DbExecutor, discordId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(verificationSessions)
    .where(and(eq(verificationSessions.discordId, discordId), gte(verificationSessions.createdAt, since)));
  return rows[0]?.value ?? 0;
}

export async function expireVerificationSessions(db: DbExecutor, now = new Date()): Promise<number> {
  const rows = await db
    .update(verificationSessions)
    .set({ status: "expired" })
    .where(and(inArray(verificationSessions.status, ["pending", "oauth_completed"]), lte(verificationSessions.expiresAt, now)))
    .returning({ id: verificationSessions.id });
  return rows.length;
}

export interface CreateVerificationAttemptInput {
  sessionId: string;
  discordId: string;
  attemptNumber: number;
  turnstileTokenHash: string;
  idempotencyKey: string;
}

/**
 * Reserves a CAPTCHA token. Returns null when the token hash already exists,
 * which is how replay is detected (the column is unique).
 */
export async function createVerificationAttempt(
  db: DbExecutor,
  input: CreateVerificationAttemptInput,
): Promise<VerificationAttemptRow | null> {
  const rows = await db
    .insert(verificationAttempts)
    .values({ ...input, turnstileSuccess: false, outcome: "pending" })
    .onConflictDoNothing()
    .returning();
  return rows[0] ?? null;
}

export async function updateVerificationAttempt(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof verificationAttempts.$inferInsert>,
): Promise<void> {
  await db.update(verificationAttempts).set(patch).where(eq(verificationAttempts.id, id));
}

export async function countFailedAttemptsSince(db: DbExecutor, discordId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(verificationAttempts)
    .where(
      and(
        eq(verificationAttempts.discordId, discordId),
        eq(verificationAttempts.turnstileSuccess, false),
        gte(verificationAttempts.createdAt, since),
      ),
    );
  return rows[0]?.value ?? 0;
}

export async function listVerificationAttempts(
  db: DbExecutor,
  filters: { discordId?: string; page: number; pageSize: number },
): Promise<{ items: VerificationAttemptRow[]; total: number }> {
  const where = filters.discordId ? eq(verificationAttempts.discordId, filters.discordId) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(verificationAttempts)
      .where(where)
      .orderBy(desc(verificationAttempts.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(verificationAttempts).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function deleteVerificationAttemptsOlderThan(db: DbExecutor, cutoff: Date): Promise<number> {
  const rows = await db
    .delete(verificationAttempts)
    .where(lte(verificationAttempts.createdAt, cutoff))
    .returning({ id: verificationAttempts.id });
  return rows.length;
}

/* -------------------------------------------------------------------------- */
/* Risk                                                                        */
/* -------------------------------------------------------------------------- */

export interface InsertRiskAssessmentInput {
  discordId: string;
  context: string;
  score: number;
  signals: RiskSignal[];
  action: string;
  policyVersion: string;
}

export async function insertRiskAssessment(
  db: DbExecutor,
  input: InsertRiskAssessmentInput,
): Promise<RiskAssessmentRow> {
  const rows = await db.insert(riskAssessments).values(input).returning();
  const row = rows[0];
  if (!row) throw new Error("insertRiskAssessment returned no row");
  return row;
}

export async function listRiskAssessments(
  db: DbExecutor,
  discordId: string,
  limit = 20,
): Promise<RiskAssessmentRow[]> {
  return db
    .select()
    .from(riskAssessments)
    .where(eq(riskAssessments.discordId, discordId))
    .orderBy(desc(riskAssessments.createdAt))
    .limit(limit);
}

export async function reviewRiskAssessment(
  db: DbExecutor,
  id: string,
  input: { outcome: string; reviewedBy: string },
): Promise<boolean> {
  const rows = await db
    .update(riskAssessments)
    .set({ reviewOutcome: input.outcome, reviewedBy: input.reviewedBy, reviewedAt: new Date() })
    .where(eq(riskAssessments.id, id))
    .returning({ id: riskAssessments.id });
  return rows.length > 0;
}

/* -------------------------------------------------------------------------- */
/* Security events                                                             */
/* -------------------------------------------------------------------------- */

export interface InsertSecurityEventInput {
  guildId: string;
  type: string;
  severity: "low" | "medium" | "high" | "critical";
  discordId?: string | null;
  actorId?: string | null;
  channelId?: string | null;
  description: string;
  metadata?: Record<string, unknown>;
}

export async function insertSecurityEvent(db: DbExecutor, input: InsertSecurityEventInput): Promise<SecurityEventRow> {
  const rows = await db
    .insert(securityEvents)
    .values({
      guildId: input.guildId,
      type: input.type,
      severity: input.severity,
      discordId: input.discordId ?? null,
      actorId: input.actorId ?? null,
      channelId: input.channelId ?? null,
      description: input.description,
      metadata: input.metadata ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("insertSecurityEvent returned no row");
  return row;
}

export interface SecurityEventFilters {
  type?: string;
  severity?: "low" | "medium" | "high" | "critical";
  discordId?: string;
  from?: Date;
  to?: Date;
  page: number;
  pageSize: number;
}

export async function listSecurityEvents(
  db: DbExecutor,
  filters: SecurityEventFilters,
): Promise<{ items: SecurityEventRow[]; total: number }> {
  const conditions: SQL[] = [];
  if (filters.type) conditions.push(eq(securityEvents.type, filters.type));
  if (filters.severity) conditions.push(eq(securityEvents.severity, filters.severity));
  if (filters.discordId) conditions.push(eq(securityEvents.discordId, filters.discordId));
  if (filters.from) conditions.push(gte(securityEvents.createdAt, filters.from));
  if (filters.to) conditions.push(lte(securityEvents.createdAt, filters.to));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(securityEvents)
      .where(where)
      .orderBy(desc(securityEvents.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(securityEvents).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function countSecurityEventsSince(db: DbExecutor, since: Date): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(securityEvents)
    .where(gte(securityEvents.createdAt, since));
  return rows[0]?.value ?? 0;
}

/** Counts a member's leave events in a window (join-and-leave detection). */
export async function countMemberLeavesSince(db: DbExecutor, discordId: string, since: Date): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(securityEvents)
    .where(
      and(
        eq(securityEvents.discordId, discordId),
        eq(securityEvents.type, "member.leave"),
        gte(securityEvents.createdAt, since),
      ),
    );
  return rows[0]?.value ?? 0;
}

export async function deleteSecurityEventsOlderThan(db: DbExecutor, cutoff: Date): Promise<number> {
  const rows = await db
    .delete(securityEvents)
    .where(lte(securityEvents.createdAt, cutoff))
    .returning({ id: securityEvents.id });
  return rows.length;
}

/* -------------------------------------------------------------------------- */
/* Quarantine                                                                  */
/* -------------------------------------------------------------------------- */

export async function getActiveQuarantine(db: DbExecutor, discordId: string): Promise<QuarantineRow | null> {
  return (
    (await db.query.quarantineRecords.findFirst({
      where: and(eq(quarantineRecords.discordId, discordId), eq(quarantineRecords.status, "active")),
    })) ?? null
  );
}

export interface CreateQuarantineInput {
  discordId: string;
  reason: string;
  quarantinedBy: string;
  riskAssessmentId?: string | null;
  expiresAt?: Date | null;
}

/** Returns null when the member is already quarantined (idempotent). */
export async function createQuarantine(db: DbExecutor, input: CreateQuarantineInput): Promise<QuarantineRow | null> {
  const rows = await db
    .insert(quarantineRecords)
    .values({
      discordId: input.discordId,
      reason: input.reason,
      quarantinedBy: input.quarantinedBy,
      riskAssessmentId: input.riskAssessmentId ?? null,
      expiresAt: input.expiresAt ?? null,
    })
    .onConflictDoNothing()
    .returning();
  return rows[0] ?? null;
}

export async function releaseQuarantine(
  db: DbExecutor,
  id: string,
  input: { releasedBy: string; reason: string; status?: "released" | "expired" },
): Promise<boolean> {
  const rows = await db
    .update(quarantineRecords)
    .set({
      status: input.status ?? "released",
      releasedBy: input.releasedBy,
      releasedAt: new Date(),
      releaseReason: input.reason,
    })
    .where(and(eq(quarantineRecords.id, id), eq(quarantineRecords.status, "active")))
    .returning({ id: quarantineRecords.id });
  return rows.length > 0;
}

export async function listQuarantineRecords(
  db: DbExecutor,
  filters: { status?: "active" | "released" | "expired"; page: number; pageSize: number },
): Promise<{ items: QuarantineRow[]; total: number }> {
  const where = filters.status ? eq(quarantineRecords.status, filters.status) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(quarantineRecords)
      .where(where)
      .orderBy(desc(quarantineRecords.quarantinedAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(quarantineRecords).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function countActiveQuarantines(db: DbExecutor): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(quarantineRecords)
    .where(eq(quarantineRecords.status, "active"));
  return rows[0]?.value ?? 0;
}

/** Returns active quarantines whose expiry has passed. */
export async function listExpiredQuarantines(db: DbExecutor, now = new Date()): Promise<QuarantineRow[]> {
  return db
    .select()
    .from(quarantineRecords)
    .where(and(eq(quarantineRecords.status, "active"), lte(quarantineRecords.expiresAt, now)));
}

/* -------------------------------------------------------------------------- */
/* Raids                                                                       */
/* -------------------------------------------------------------------------- */

export interface CreateRaidIncidentInput {
  guildId: string;
  type: RaidIncidentRow["type"];
  severity: "low" | "medium" | "high" | "critical";
  startedAt: Date;
  detectedBy: string;
  metrics?: Record<string, unknown>;
  actionsTaken?: string[];
  notes?: string;
}

export async function createRaidIncident(db: DbExecutor, input: CreateRaidIncidentInput): Promise<RaidIncidentRow> {
  const rows = await db
    .insert(raidIncidents)
    .values({
      guildId: input.guildId,
      type: input.type,
      severity: input.severity,
      startedAt: input.startedAt,
      detectedBy: input.detectedBy,
      metrics: input.metrics ?? {},
      actionsTaken: input.actionsTaken ?? [],
      notes: input.notes ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createRaidIncident returned no row");
  return row;
}

export async function getActiveRaidIncident(
  db: DbExecutor,
  type?: RaidIncidentRow["type"],
): Promise<RaidIncidentRow | null> {
  const conditions: SQL[] = [eq(raidIncidents.status, "active")];
  if (type) conditions.push(eq(raidIncidents.type, type));
  return (
    (await db.query.raidIncidents.findFirst({
      where: and(...conditions),
      orderBy: [desc(raidIncidents.startedAt)],
    })) ?? null
  );
}

export async function updateRaidIncident(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof raidIncidents.$inferInsert>,
): Promise<RaidIncidentRow | null> {
  const rows = await db
    .update(raidIncidents)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(raidIncidents.id, id))
    .returning();
  return rows[0] ?? null;
}

export async function listRaidIncidents(
  db: DbExecutor,
  filters: { status?: RaidIncidentRow["status"]; page: number; pageSize: number },
): Promise<{ items: RaidIncidentRow[]; total: number }> {
  const where = filters.status ? eq(raidIncidents.status, filters.status) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(raidIncidents)
      .where(where)
      .orderBy(desc(raidIncidents.startedAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(raidIncidents).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/* -------------------------------------------------------------------------- */
/* Lockdown                                                                    */
/* -------------------------------------------------------------------------- */

export async function getActiveLockdown(db: DbExecutor, guildId: string): Promise<LockdownSnapshotRow | null> {
  return (
    (await db.query.lockdownSnapshots.findFirst({
      where: and(eq(lockdownSnapshots.guildId, guildId), eq(lockdownSnapshots.status, "active")),
    })) ?? null
  );
}

/**
 * Claims the lockdown slot for the guild. Returns null when another process
 * already holds it (partial unique index), which makes activation idempotent
 * across the bot, the dashboard and the worker.
 */
export async function createLockdownSnapshot(
  db: DbExecutor,
  input: {
    guildId: string;
    reason: string;
    triggeredBy: string;
    raidIncidentId?: string | null;
    overwrites?: ManagedOverwrite[];
  },
): Promise<LockdownSnapshotRow | null> {
  const rows = await db
    .insert(lockdownSnapshots)
    .values({
      guildId: input.guildId,
      reason: input.reason,
      triggeredBy: input.triggeredBy,
      raidIncidentId: input.raidIncidentId ?? null,
      overwrites: input.overwrites ?? [],
    })
    .onConflictDoNothing()
    .returning();
  return rows[0] ?? null;
}

export async function updateLockdownSnapshot(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof lockdownSnapshots.$inferInsert>,
): Promise<LockdownSnapshotRow | null> {
  const rows = await db.update(lockdownSnapshots).set(patch).where(eq(lockdownSnapshots.id, id)).returning();
  return rows[0] ?? null;
}

export async function listLockdowns(
  db: DbExecutor,
  filters: { page: number; pageSize: number },
): Promise<{ items: LockdownSnapshotRow[]; total: number }> {
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(lockdownSnapshots)
      .orderBy(desc(lockdownSnapshots.triggeredAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(lockdownSnapshots),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}
