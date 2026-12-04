import { and, count, desc, eq, ilike, isNull, or, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../client.js";
import { users } from "../schema/core.js";

export type UserRow = typeof users.$inferSelect;

export interface UpsertUserInput {
  discordId: string;
  username?: string | null;
  globalName?: string | null;
  avatarUrl?: string | null;
  isBot?: boolean;
}

/**
 * Creates or refreshes a Discord account record. Display fields are only
 * overwritten when the caller supplies them, so a bootstrap placeholder row
 * (owner before first login) keeps working.
 */
export async function upsertDiscordUser(db: DbExecutor, input: UpsertUserInput): Promise<UserRow> {
  const now = new Date();
  const rows = await db
    .insert(users)
    .values({
      discordId: input.discordId,
      username: input.username ?? null,
      globalName: input.globalName ?? null,
      avatarUrl: input.avatarUrl ?? null,
      isBot: input.isBot ?? false,
      lastSeenAt: now,
    })
    .onConflictDoUpdate({
      target: users.discordId,
      set: {
        ...(input.username !== undefined ? { username: input.username } : {}),
        ...(input.globalName !== undefined ? { globalName: input.globalName } : {}),
        ...(input.avatarUrl !== undefined ? { avatarUrl: input.avatarUrl } : {}),
        ...(input.isBot !== undefined ? { isBot: input.isBot } : {}),
        lastSeenAt: now,
        updatedAt: now,
      },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertDiscordUser returned no row");
  return row;
}

export async function getUserByDiscordId(db: DbExecutor, discordId: string): Promise<UserRow | null> {
  const row = await (db as Database).query.users.findFirst({ where: eq(users.discordId, discordId) });
  return row ?? null;
}

export async function markUserLogin(db: DbExecutor, discordId: string): Promise<void> {
  const now = new Date();
  await db.update(users).set({ lastLoginAt: now, lastSeenAt: now, updatedAt: now }).where(eq(users.discordId, discordId));
}

export async function listUsers(
  db: DbExecutor,
  filters: { search?: string; page: number; pageSize: number },
): Promise<{ items: UserRow[]; total: number }> {
  const conditions: SQL[] = [isNull(users.deletedAt)];
  if (filters.search) {
    const pattern = `%${filters.search}%`;
    conditions.push(or(ilike(users.username, pattern), ilike(users.globalName, pattern), ilike(users.discordId, pattern))!);
  }
  const where = and(...conditions);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(users)
      .where(where)
      .orderBy(desc(users.lastSeenAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    (db as Database).select({ value: count() }).from(users).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}
