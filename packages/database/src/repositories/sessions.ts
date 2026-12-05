import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../client.js";
import { dashboardSessions } from "../schema/core.js";

export type SessionRow = typeof dashboardSessions.$inferSelect;

export interface CreateSessionInput {
  tokenHash: string;
  userId: string;
  discordId: string;
  tenantId?: string | null;
  csrfToken: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  ttlMs: number;
}

export async function createSession(db: DbExecutor, input: CreateSessionInput): Promise<SessionRow> {
  const rows = await db
    .insert(dashboardSessions)
    .values({
      tokenHash: input.tokenHash,
      userId: input.userId,
      discordId: input.discordId,
      tenantId: input.tenantId ?? null,
      csrfToken: input.csrfToken,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      expiresAt: new Date(Date.now() + input.ttlMs),
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createSession returned no row");
  return row;
}

/**
 * Looks up a session by token hash and slides its expiry forward.
 * Returns null for unknown, revoked or expired tokens.
 */
export async function findActiveSessionByTokenHash(
  db: DbExecutor,
  tokenHash: string,
  ttlMs: number,
  now = new Date(),
): Promise<SessionRow | null> {
  const rows = await db
    .update(dashboardSessions)
    .set({ lastActiveAt: now, expiresAt: new Date(now.getTime() + ttlMs) })
    .where(
      and(
        eq(dashboardSessions.tokenHash, tokenHash),
        isNull(dashboardSessions.revokedAt),
        gt(dashboardSessions.expiresAt, now),
      ),
    )
    .returning();
  return rows[0] ?? null;
}

/**
 * Records the tenant a session has selected. The value is only a hint: every
 * request re-validates the membership before using it.
 */
export async function setSessionTenant(
  db: DbExecutor,
  sessionId: string,
  tenantId: string | null,
): Promise<boolean> {
  const rows = await db
    .update(dashboardSessions)
    .set({ tenantId, lastActiveAt: new Date() })
    .where(and(eq(dashboardSessions.id, sessionId), isNull(dashboardSessions.revokedAt)))
    .returning({ id: dashboardSessions.id });
  return rows.length > 0;
}

export async function revokeSession(db: DbExecutor, sessionId: string, reason: string): Promise<boolean> {
  const rows = await db
    .update(dashboardSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(dashboardSessions.id, sessionId), isNull(dashboardSessions.revokedAt)))
    .returning({ id: dashboardSessions.id });
  return rows.length > 0;
}

export async function revokeSessionsForDiscordId(
  db: DbExecutor,
  discordId: string,
  reason: string,
): Promise<number> {
  const rows = await db
    .update(dashboardSessions)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(dashboardSessions.discordId, discordId), isNull(dashboardSessions.revokedAt)))
    .returning({ id: dashboardSessions.id });
  return rows.length;
}

export async function listActiveSessionsForDiscordId(
  db: DbExecutor,
  discordId: string,
): Promise<SessionRow[]> {
  return db
    .select()
    .from(dashboardSessions)
    .where(
      and(
        eq(dashboardSessions.discordId, discordId),
        isNull(dashboardSessions.revokedAt),
        gt(dashboardSessions.expiresAt, new Date()),
      ),
    );
}

/** Prunes sessions only through the database-owned fixed seven-day retention capability. */
export async function pruneExpiredSessions(db: DbExecutor): Promise<number> {
  const result = await db.execute(sql`SELECT guardian_private.prune_expired_dashboard_sessions() AS deleted`);
  const rows = (result as unknown as { rows?: Array<{ deleted: number | string }> }).rows ?? [];
  return Number(rows[0]?.deleted ?? 0);
}

export async function countActiveSessions(db: DbExecutor): Promise<number> {
  const rows = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(dashboardSessions)
    .where(and(isNull(dashboardSessions.revokedAt), gt(dashboardSessions.expiresAt, new Date())));
  return rows[0]?.value ?? 0;
}
