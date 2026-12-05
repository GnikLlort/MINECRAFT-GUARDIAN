import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbExecutor } from "../client.js";
import { oauthStates } from "../schema/core.js";

export type OAuthStateRow = typeof oauthStates.$inferSelect;

export interface CreateOAuthStateInput {
  stateHash: string;
  purpose: "dashboard_login" | "verification" | "bot_install" | "guild_sync";
  redirectPath?: string | null;
  /** Bound identity for flows such as bot installation. */
  discordUserId?: string | null;
  verificationSessionId?: string | null;
  ipAddress?: string | null;
  ttlMs: number;
}

export async function createOAuthState(db: DbExecutor, input: CreateOAuthStateInput): Promise<OAuthStateRow> {
  const rows = await db
    .insert(oauthStates)
    .values({
      stateHash: input.stateHash,
      purpose: input.purpose,
      redirectPath: input.redirectPath ?? null,
      discordUserId: input.discordUserId ?? null,
      verificationSessionId: input.verificationSessionId ?? null,
      ipAddress: input.ipAddress ?? null,
      expiresAt: new Date(Date.now() + input.ttlMs),
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createOAuthState returned no row");
  return row;
}

/**
 * Atomically consumes a state value. The `consumed_at IS NULL` predicate makes
 * the update single-use even when two callbacks race.
 */
/** Reads an unconsumed, unexpired state without consuming it. */
export async function findOAuthState(
  db: DbExecutor,
  stateHash: string,
  now = new Date(),
): Promise<OAuthStateRow | null> {
  const rows = await db
    .select()
    .from(oauthStates)
    .where(
      and(
        eq(oauthStates.stateHash, stateHash),
        isNull(oauthStates.consumedAt),
        gt(oauthStates.expiresAt, now),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function consumeOAuthState(
  db: DbExecutor,
  stateHash: string,
  now = new Date(),
): Promise<OAuthStateRow | null> {
  const rows = await db
    .update(oauthStates)
    .set({ consumedAt: now })
    .where(
      and(
        eq(oauthStates.stateHash, stateHash),
        isNull(oauthStates.consumedAt),
        gt(oauthStates.expiresAt, now),
      ),
    )
    .returning();
  return rows[0] ?? null;
}

export async function pruneExpiredOAuthStates(db: DbExecutor): Promise<number> {
  const result = await db.execute(sql`SELECT guardian_private.prune_expired_oauth_states() AS deleted`);
  const rows = (result as unknown as { rows?: Array<{ deleted: number | string }> }).rows ?? [];
  return Number(rows[0]?.deleted ?? 0);
}
