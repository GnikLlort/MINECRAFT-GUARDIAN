import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lte, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor, DbTransaction } from "../client.js";
import { ECONOMY_MAX_BALANCE } from "../schema/community.js";
import { requireTenantId } from "../tenant-scope.js";
import {
  achievements,
  economyAccounts,
  economyTransactions,
  events,
  giveawayEntries,
  giveaways,
  inventoryItems,
  levelProfiles,
  memberAchievements,
  memberBirthdays,
  polls,
  pollVotes,
  roleConfig,
  scheduledAnnouncements,
  shopItems,
  starboardEntries,
  suggestionVotes,
  suggestions,
  temporaryRoles,
  ticketEvents,
  ticketMessages,
  tickets,
  type GiveawayRequirements,
  type PollOption,
  type TicketAttachment,
} from "../schema/community.js";

export type TicketRow = typeof tickets.$inferSelect;
export type TicketMessageRow = typeof ticketMessages.$inferSelect;
export type GiveawayRow = typeof giveaways.$inferSelect;
export type SuggestionRow = typeof suggestions.$inferSelect;
export type PollRow = typeof polls.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type LevelProfileRow = typeof levelProfiles.$inferSelect;
export type EconomyAccountRow = typeof economyAccounts.$inferSelect;
export type EconomyTransactionRow = typeof economyTransactions.$inferSelect;
export type ShopItemRow = typeof shopItems.$inferSelect;
export type InventoryItemRow = typeof inventoryItems.$inferSelect;
export type AchievementRow = typeof achievements.$inferSelect;
export type StarboardEntryRow = typeof starboardEntries.$inferSelect;
export type TemporaryRoleRow = typeof temporaryRoles.$inferSelect;
export type RoleConfigRow = typeof roleConfig.$inferSelect;
export type ScheduledAnnouncementRow = typeof scheduledAnnouncements.$inferSelect;
export type BirthdayRow = typeof memberBirthdays.$inferSelect;

type Db = DbExecutor;

/** Claim cooldowns. Slightly shorter than the calendar period so a daily claim is never lost to clock drift. */
export const DAILY_COOLDOWN_MS = 20 * 3_600_000;
export const WEEKLY_COOLDOWN_MS = 6 * 86_400_000;

/* -------------------------------------------------------------------------- */
/* Tickets                                                                     */
/* -------------------------------------------------------------------------- */

export async function createTicket(
  db: DbExecutor,
  input: {
    guildId: string;
    type: TicketRow["type"];
    ownerDiscordId: string;
    subject: string;
    channelId?: string | null;
    staffDiscordIds?: string[];
  },
): Promise<TicketRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(tickets)
    .values({
      tenantId,
      guildId: input.guildId,
      type: input.type,
      ownerDiscordId: input.ownerDiscordId,
      subject: input.subject,
      channelId: input.channelId ?? null,
      staffDiscordIds: input.staffDiscordIds ?? [],
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createTicket returned no row");
  return row;
}

export async function getTicketById(db: DbExecutor, id: string): Promise<TicketRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, id), eq(tickets.tenantId, tenantId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getTicketByChannel(db: Database, channelId: string): Promise<TicketRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.tickets.findFirst({
      where: and(eq(tickets.channelId, channelId), eq(tickets.tenantId, tenantId)),
    })) ?? null
  );
}

/** Open or claimed tickets owned by a member, newest first. */
export async function listOpenTicketsForOwner(db: DbExecutor, ownerDiscordId: string): Promise<TicketRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(tickets)
    .where(
      and(
        eq(tickets.tenantId, tenantId),
        eq(tickets.ownerDiscordId, ownerDiscordId),
        inArray(tickets.status, ["open", "claimed"]),
      ),
    )
    .orderBy(desc(tickets.createdAt));
}

export async function listTickets(
  db: Database,
  filters: { status?: TicketRow["status"]; type?: TicketRow["type"]; ownerDiscordId?: string; page: number; pageSize: number },
): Promise<{ items: TicketRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const conditions: SQL[] = [eq(tickets.tenantId, tenantId)];
  if (filters.status) conditions.push(eq(tickets.status, filters.status));
  if (filters.type) conditions.push(eq(tickets.type, filters.type));
  if (filters.ownerDiscordId) conditions.push(eq(tickets.ownerDiscordId, filters.ownerDiscordId));
  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(tickets)
      .where(where)
      .orderBy(desc(tickets.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(tickets).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function deleteTicket(db: DbExecutor, id: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(tickets)
    .where(and(eq(tickets.id, id), eq(tickets.tenantId, tenantId)))
    .returning({ id: tickets.id });
  return rows.length > 0;
}

export async function updateTicket(db: DbExecutor, id: string, patch: Partial<typeof tickets.$inferInsert>): Promise<TicketRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(tickets)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(tickets.id, id), eq(tickets.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function addTicketMessage(
  db: DbExecutor,
  input: {
    ticketId: string;
    discordMessageId?: string | null;
    authorDiscordId: string;
    authorIsStaff: boolean;
    isSystem?: boolean;
    content: string;
    attachments?: TicketAttachment[];
  },
): Promise<TicketMessageRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(ticketMessages)
    .values({
      tenantId,
      ticketId: input.ticketId,
      discordMessageId: input.discordMessageId ?? null,
      authorDiscordId: input.authorDiscordId,
      authorIsStaff: input.authorIsStaff,
      isSystem: input.isSystem ?? false,
      content: input.content,
      attachments: input.attachments ?? [],
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("addTicketMessage returned no row");
  return row;
}

export async function listTicketMessages(db: DbExecutor, ticketId: string): Promise<TicketMessageRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(ticketMessages)
    .where(and(eq(ticketMessages.tenantId, tenantId), eq(ticketMessages.ticketId, ticketId)))
    .orderBy(asc(ticketMessages.createdAt));
}

export async function addTicketEvent(
  db: DbExecutor,
  input: { ticketId: string; actorDiscordId: string; eventType: string; metadata?: Record<string, unknown> },
): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db.insert(ticketEvents).values({ tenantId, ...input, metadata: input.metadata ?? {} });
}

export async function countTicketsByStatus(db: Database): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ status: tickets.status, value: count() })
    .from(tickets)
    .where(eq(tickets.tenantId, tenantId))
    .groupBy(tickets.status);
  return Object.fromEntries(rows.map((row) => [row.status, row.value]));
}

/* -------------------------------------------------------------------------- */
/* Economy                                                                     */
/* -------------------------------------------------------------------------- */

export async function ensureEconomyAccount(db: DbExecutor, discordId: string): Promise<EconomyAccountRow> {
  const tenantId = await requireTenantId(db);
  await db.insert(economyAccounts).values({ tenantId, discordId }).onConflictDoNothing();
  const rows = await (db as Db)
    .select()
    .from(economyAccounts)
    .where(and(eq(economyAccounts.tenantId, tenantId), eq(economyAccounts.discordId, discordId)));
  const row = rows[0];
  if (!row) throw new Error("economy account missing after upsert");
  return row;
}

export async function getEconomyAccount(db: Database, discordId: string): Promise<EconomyAccountRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.economyAccounts.findFirst({
      where: and(eq(economyAccounts.tenantId, tenantId), eq(economyAccounts.discordId, discordId)),
    })) ?? null
  );
}

/** Thrown when a debit would take a balance below zero. */
export class InsufficientFundsError extends Error {
  readonly code = "INSUFFICIENT_FUNDS";
  constructor() {
    super("Insufficient balance");
    this.name = "InsufficientFundsError";
  }
}

/** Thrown when a credit would take a balance above the schema maximum. */
export class BalanceLimitError extends Error {
  readonly code = "BALANCE_LIMIT";
  constructor(readonly limit: number) {
    super(`Balance would exceed ${limit}`);
    this.name = "BalanceLimitError";
  }
}

export interface TransactionInput {
  discordId: string;
  type: EconomyTransactionRow["type"];
  /** Signed integer amount: positive credits, negative debits. */
  amount: number;
  idempotencyKey: string;
  createdBy: string;
  reason?: string | null;
  counterpartyDiscordId?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
}

export interface TransactionResult {
  account: EconomyAccountRow;
  transaction: EconomyTransactionRow | null;
  /** True when the idempotency key had already been used. */
  duplicate: boolean;
}

/** Takes a row lock on the account so balance changes for one member serialise. */
export async function lockAccount(db: DbTransaction, discordId: string): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db
    .select({ id: economyAccounts.id })
    .from(economyAccounts)
    .where(and(eq(economyAccounts.tenantId, tenantId), eq(economyAccounts.discordId, discordId)))
    .for("update");
}

/**
 * Applies a balance change atomically.
 *
 * The account row is locked first, so two concurrent calls with the same
 * idempotency key cannot both apply the change: the second one sees the
 * committed ledger row and returns `duplicate`. The UPDATE carries the
 * balance guards, so a balance can never leave the 0..ECONOMY_MAX_BALANCE
 * range. Callers must run this inside a transaction.
 */
export async function applyTransaction(db: DbTransaction, input: TransactionInput): Promise<TransactionResult> {
  if (!Number.isSafeInteger(input.amount)) throw new Error("Economy amounts must be safe integers");
  const tenantId = await requireTenantId(db);
  await ensureEconomyAccount(db, input.discordId);
  await lockAccount(db, input.discordId);

  const existing = await db
    .select()
    .from(economyTransactions)
    .where(
      and(
        eq(economyTransactions.tenantId, tenantId),
        eq(economyTransactions.idempotencyKey, input.idempotencyKey),
      ),
    );
  if (existing[0]) {
    const rows = await db
      .select()
      .from(economyAccounts)
      .where(and(eq(economyAccounts.tenantId, tenantId), eq(economyAccounts.discordId, input.discordId)));
    const account = rows[0];
    if (!account) throw new Error("economy account missing after upsert");
    return { account, transaction: existing[0], duplicate: true };
  }

  const delta = input.amount;
  const updated = await db
    .update(economyAccounts)
    .set({
      balance: sql`${economyAccounts.balance} + ${delta}`,
      lifetimeEarned: sql`${economyAccounts.lifetimeEarned} + ${Math.max(0, delta)}`,
      lifetimeSpent: sql`${economyAccounts.lifetimeSpent} + ${Math.max(0, -delta)}`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(economyAccounts.tenantId, tenantId),
        eq(economyAccounts.discordId, input.discordId),
        sql`${economyAccounts.balance} + ${delta} >= 0`,
        sql`${economyAccounts.balance} + ${delta} <= ${ECONOMY_MAX_BALANCE}`,
      ),
    )
    .returning();
  const account = updated[0];
  if (!account) {
    throw delta < 0 ? new InsufficientFundsError() : new BalanceLimitError(ECONOMY_MAX_BALANCE);
  }

  const rows = await db
    .insert(economyTransactions)
    .values({
      tenantId,
      accountId: account.id,
      discordId: input.discordId,
      type: input.type,
      amount: delta,
      balanceAfter: account.balance,
      counterpartyDiscordId: input.counterpartyDiscordId ?? null,
      referenceType: input.referenceType ?? null,
      referenceId: input.referenceId ?? null,
      idempotencyKey: input.idempotencyKey,
      reason: input.reason ?? null,
      createdBy: input.createdBy,
    })
    .returning();
  return { account, transaction: rows[0] ?? null, duplicate: false };
}

export async function setClaimTimestamp(
  db: DbTransaction,
  discordId: string,
  field: "lastDailyAt" | "lastWeeklyAt",
  when: Date,
): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const column = field === "lastDailyAt" ? economyAccounts.lastDailyAt : economyAccounts.lastWeeklyAt;
  // Only set the timestamp when the previous claim is outside the cooldown.
  const cooldownMs = field === "lastDailyAt" ? DAILY_COOLDOWN_MS : WEEKLY_COOLDOWN_MS;
  const rows = await db
    .update(economyAccounts)
    .set({ [field]: when, updatedAt: new Date() })
    .where(
      and(
        eq(economyAccounts.tenantId, tenantId),
        eq(economyAccounts.discordId, discordId),
        sql`(${column} IS NULL OR ${column} <= ${new Date(when.getTime() - cooldownMs)})`,
      ),
    )
    .returning({ id: economyAccounts.id });
  return rows.length > 0;
}

export async function listTransactions(
  db: Database,
  filters: { discordId: string; page: number; pageSize: number },
): Promise<{ items: EconomyTransactionRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = and(
    eq(economyTransactions.tenantId, tenantId),
    eq(economyTransactions.discordId, filters.discordId),
  );
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(economyTransactions)
      .where(where)
      .orderBy(desc(economyTransactions.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(economyTransactions).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function getEconomyLeaderboard(db: Database, limit = 25): Promise<EconomyAccountRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(economyAccounts)
    .where(eq(economyAccounts.tenantId, tenantId))
    .orderBy(desc(economyAccounts.balance))
    .limit(limit);
}

export async function listShopItems(db: Database, enabledOnly = false): Promise<ShopItemRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(shopItems)
    .where(
      enabledOnly
        ? and(eq(shopItems.tenantId, tenantId), eq(shopItems.enabled, true))
        : eq(shopItems.tenantId, tenantId),
    )
    .orderBy(asc(shopItems.price));
}

export async function getShopItem(db: Database, id: string): Promise<ShopItemRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.shopItems.findFirst({
      where: and(eq(shopItems.id, id), eq(shopItems.tenantId, tenantId)),
    })) ?? null
  );
}

export async function createShopItem(
  db: DbExecutor,
  input: { name: string; description?: string | null; price: number; type: ShopItemRow["type"]; roleId?: string | null; stock?: number | null },
): Promise<ShopItemRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(shopItems)
    .values({
      tenantId,
      name: input.name,
      description: input.description ?? null,
      price: input.price,
      type: input.type,
      roleId: input.roleId ?? null,
      stock: input.stock ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createShopItem returned no row");
  return row;
}

export async function decrementStock(db: DbTransaction, itemId: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(shopItems)
    .set({ stock: sql`${shopItems.stock} - 1`, updatedAt: new Date() })
    .where(
      and(
        eq(shopItems.tenantId, tenantId),
        eq(shopItems.id, itemId),
        sql`(${shopItems.stock} IS NULL OR ${shopItems.stock} > 0)`,
      ),
    )
    .returning({ id: shopItems.id });
  return rows.length > 0;
}

export async function addInventoryItem(db: DbTransaction, discordId: string, itemId: string, quantity = 1): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db
    .insert(inventoryItems)
    .values({ tenantId, discordId, itemId, quantity })
    .onConflictDoUpdate({
      target: [inventoryItems.tenantId, inventoryItems.discordId, inventoryItems.itemId],
      set: { quantity: sql`${inventoryItems.quantity} + ${quantity}` },
    });
}

/**
 * Removes units from an inventory entry, deleting the row when it reaches
 * zero. Returns false when the member does not hold that many units.
 */
export async function removeInventoryItem(db: DbTransaction, discordId: string, itemId: string, quantity = 1): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const match = and(
    eq(inventoryItems.tenantId, tenantId),
    eq(inventoryItems.discordId, discordId),
    eq(inventoryItems.itemId, itemId),
  );
  const rows = await db.select({ quantity: inventoryItems.quantity }).from(inventoryItems).where(match).for("update");
  const row = rows[0];
  if (!row || row.quantity < quantity) return false;
  // The table forbids quantity 0, so the last unit is removed by deleting the row.
  if (row.quantity === quantity) await db.delete(inventoryItems).where(match);
  else await db.update(inventoryItems).set({ quantity: row.quantity - quantity }).where(match);
  return true;
}

/** Puts one unit back in stock. Unlimited stock (NULL) stays NULL. */
export async function incrementStock(db: DbTransaction, itemId: string): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db
    .update(shopItems)
    .set({ stock: sql`${shopItems.stock} + 1`, updatedAt: new Date() })
    .where(
      and(
        eq(shopItems.tenantId, tenantId),
        eq(shopItems.id, itemId),
        sql`${shopItems.stock} IS NOT NULL`,
      ),
    );
}

export async function listInventory(db: Database, discordId: string): Promise<(InventoryItemRow & { item: ShopItemRow })[]> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ inventory: inventoryItems, item: shopItems })
    .from(inventoryItems)
    .innerJoin(shopItems, eq(inventoryItems.itemId, shopItems.id))
    .where(and(eq(inventoryItems.tenantId, tenantId), eq(inventoryItems.discordId, discordId)));
  return rows.map((row) => ({ ...row.inventory, item: row.item }));
}

/* -------------------------------------------------------------------------- */
/* Levels and achievements                                                     */
/* -------------------------------------------------------------------------- */

export async function getLevelProfile(db: DbExecutor, discordId: string): Promise<LevelProfileRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.levelProfiles.findFirst({
      where: and(eq(levelProfiles.tenantId, tenantId), eq(levelProfiles.discordId, discordId)),
    })) ?? null
  );
}

/** Adds XP atomically and returns the new profile. */
export async function addXp(db: DbTransaction, discordId: string, xp: number, level: number, when: Date): Promise<LevelProfileRow> {
  const tenantId = await requireTenantId(db);
  await db.insert(levelProfiles).values({ tenantId, discordId }).onConflictDoNothing();
  const rows = await db
    .update(levelProfiles)
    .set({
      xp: sql`${levelProfiles.xp} + ${xp}`,
      level,
      messageCount: sql`${levelProfiles.messageCount} + 1`,
      lastXpAt: when,
      lastMessageAt: when,
      updatedAt: when,
    })
    .where(and(eq(levelProfiles.tenantId, tenantId), eq(levelProfiles.discordId, discordId)))
    .returning();
  const row = rows[0];
  if (!row) throw new Error("level profile missing after upsert");
  return row;
}

export async function recordMessage(db: DbTransaction, discordId: string, when: Date): Promise<void> {
  const tenantId = await requireTenantId(db);
  await db
    .insert(levelProfiles)
    .values({ tenantId, discordId, messageCount: 1, lastMessageAt: when })
    .onConflictDoUpdate({
      target: [levelProfiles.tenantId, levelProfiles.discordId],
      set: { messageCount: sql`${levelProfiles.messageCount} + 1`, lastMessageAt: when, updatedAt: when },
    });
}

export async function getLevelLeaderboard(db: Database, limit = 25): Promise<LevelProfileRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(levelProfiles)
    .where(eq(levelProfiles.tenantId, tenantId))
    .orderBy(desc(levelProfiles.xp))
    .limit(limit);
}

export async function listAchievements(db: Database, enabledOnly = false): Promise<AchievementRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(achievements)
    .where(
      enabledOnly
        ? and(eq(achievements.tenantId, tenantId), eq(achievements.enabled, true))
        : eq(achievements.tenantId, tenantId),
    )
    .orderBy(asc(achievements.name));
}

export async function grantAchievement(db: DbExecutor, discordId: string, achievementId: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(memberAchievements)
    .values({ tenantId, discordId, achievementId })
    .onConflictDoNothing()
    .returning({ id: memberAchievements.id });
  return rows.length > 0;
}

export async function listMemberAchievements(db: Database, discordId: string): Promise<AchievementRow[]> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ achievement: achievements })
    .from(memberAchievements)
    .innerJoin(achievements, eq(memberAchievements.achievementId, achievements.id))
    .where(and(eq(memberAchievements.tenantId, tenantId), eq(memberAchievements.discordId, discordId)));
  return rows.map((row) => row.achievement);
}

/* -------------------------------------------------------------------------- */
/* Giveaways                                                                   */
/* -------------------------------------------------------------------------- */

export async function createGiveaway(
  db: DbExecutor,
  input: {
    guildId: string;
    channelId: string;
    title: string;
    description?: string | null;
    prize: string;
    winnerCount: number;
    startsAt: Date;
    endsAt: Date;
    createdBy: string;
    requirements?: GiveawayRequirements;
  },
): Promise<GiveawayRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(giveaways)
    .values({
      tenantId,
      guildId: input.guildId,
      channelId: input.channelId,
      title: input.title,
      description: input.description ?? null,
      prize: input.prize,
      winnerCount: input.winnerCount,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      createdBy: input.createdBy,
      requirements: input.requirements ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createGiveaway returned no row");
  return row;
}

export async function getGiveaway(db: Database, id: string): Promise<GiveawayRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.giveaways.findFirst({
      where: and(eq(giveaways.id, id), eq(giveaways.tenantId, tenantId)),
    })) ?? null
  );
}

export async function updateGiveaway(db: DbExecutor, id: string, patch: Partial<typeof giveaways.$inferInsert>): Promise<GiveawayRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(giveaways)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(giveaways.id, id), eq(giveaways.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function enterGiveaway(db: DbExecutor, giveawayId: string, discordId: string, weight = 1): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(giveawayEntries)
    .values({ tenantId, giveawayId, discordId, weight })
    .onConflictDoNothing()
    .returning({ id: giveawayEntries.id });
  return rows.length > 0;
}

export async function listGiveawayEntries(db: Database, giveawayId: string): Promise<{ discordId: string; weight: number }[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select({ discordId: giveawayEntries.discordId, weight: giveawayEntries.weight })
    .from(giveawayEntries)
    .where(and(eq(giveawayEntries.tenantId, tenantId), eq(giveawayEntries.giveawayId, giveawayId)));
}

export async function listDueGiveaways(db: Database, now = new Date()): Promise<GiveawayRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(giveaways)
    .where(
      and(
        eq(giveaways.tenantId, tenantId),
        inArray(giveaways.status, ["scheduled", "active"]),
        lte(giveaways.endsAt, now),
      ),
    );
}

/**
 * Active giveaways that end within `until` and have not been reminded yet.
 * The reminder is sent once; `endingReminderAt` records that it was queued.
 */
export async function listGiveawaysEndingSoon(
  db: Database,
  now: Date,
  until: Date,
): Promise<GiveawayRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(giveaways)
    .where(
      and(
        eq(giveaways.tenantId, tenantId),
        inArray(giveaways.status, ["scheduled", "active"]),
        gt(giveaways.endsAt, now),
        lte(giveaways.endsAt, until),
        isNull(giveaways.endingReminderAt),
      ),
    )
    .orderBy(asc(giveaways.endsAt));
}

export async function markGiveawayReminderSent(
  db: DbExecutor,
  id: string,
  at = new Date(),
): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(giveaways)
    .set({ endingReminderAt: at, updatedAt: at })
    .where(and(eq(giveaways.tenantId, tenantId), eq(giveaways.id, id), isNull(giveaways.endingReminderAt)))
    .returning({ id: giveaways.id });
  return rows.length > 0;
}

export async function listGiveaways(
  db: Database,
  filters: { status?: GiveawayRow["status"]; page: number; pageSize: number },
): Promise<{ items: GiveawayRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = filters.status
    ? and(eq(giveaways.tenantId, tenantId), eq(giveaways.status, filters.status))
    : eq(giveaways.tenantId, tenantId);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(giveaways)
      .where(where)
      .orderBy(desc(giveaways.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(giveaways).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/* -------------------------------------------------------------------------- */
/* Suggestions and polls                                                       */
/* -------------------------------------------------------------------------- */

export async function createSuggestion(
  db: DbExecutor,
  input: { guildId: string; channelId?: string | null; authorDiscordId: string; content: string },
): Promise<SuggestionRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db.insert(suggestions).values({ ...input, tenantId }).returning();
  const row = rows[0];
  if (!row) throw new Error("createSuggestion returned no row");
  return row;
}

export async function getSuggestion(db: Database, id: string): Promise<SuggestionRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.suggestions.findFirst({
      where: and(eq(suggestions.id, id), eq(suggestions.tenantId, tenantId)),
    })) ?? null
  );
}

export async function updateSuggestion(db: DbExecutor, id: string, patch: Partial<typeof suggestions.$inferInsert>): Promise<SuggestionRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(suggestions)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(suggestions.id, id), eq(suggestions.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

/**
 * Records a vote, replacing the member's previous vote. The counters are
 * recomputed from the vote rows inside the same transaction.
 */
export async function voteSuggestion(db: DbTransaction, suggestionId: string, discordId: string, value: 1 | -1): Promise<SuggestionRow> {
  const tenantId = await requireTenantId(db);
  await db
    .insert(suggestionVotes)
    .values({ tenantId, suggestionId, discordId, value })
    .onConflictDoUpdate({ target: [suggestionVotes.suggestionId, suggestionVotes.discordId], set: { value } });
  await db
    .update(suggestions)
    .set({
      upvotes: sql`(SELECT count(*)::int FROM ${suggestionVotes} WHERE ${suggestionVotes.suggestionId} = ${suggestionId} AND ${suggestionVotes.value} = 1)`,
      downvotes: sql`(SELECT count(*)::int FROM ${suggestionVotes} WHERE ${suggestionVotes.suggestionId} = ${suggestionId} AND ${suggestionVotes.value} = -1)`,
      updatedAt: new Date(),
    })
    .where(and(eq(suggestions.id, suggestionId), eq(suggestions.tenantId, tenantId)));
  const rows = await db
    .select()
    .from(suggestions)
    .where(and(eq(suggestions.id, suggestionId), eq(suggestions.tenantId, tenantId)));
  const row = rows[0];
  if (!row) throw new Error("suggestion missing after vote");
  return row;
}

export async function listSuggestions(
  db: Database,
  filters: { status?: SuggestionRow["status"]; page: number; pageSize: number },
): Promise<{ items: SuggestionRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = filters.status
    ? and(eq(suggestions.tenantId, tenantId), eq(suggestions.status, filters.status))
    : eq(suggestions.tenantId, tenantId);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(suggestions)
      .where(where)
      .orderBy(desc(suggestions.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(suggestions).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function createPoll(
  db: DbExecutor,
  input: {
    guildId: string;
    channelId: string;
    question: string;
    options: PollOption[];
    multipleChoice: boolean;
    anonymous: boolean;
    endsAt?: Date | null;
    createdBy: string;
  },
): Promise<PollRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db.insert(polls).values({ ...input, tenantId, endsAt: input.endsAt ?? null }).returning();
  const row = rows[0];
  if (!row) throw new Error("createPoll returned no row");
  return row;
}

export async function getPoll(db: Database, id: string): Promise<PollRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.polls.findFirst({
      where: and(eq(polls.id, id), eq(polls.tenantId, tenantId)),
    })) ?? null
  );
}

export async function updatePoll(db: DbExecutor, id: string, patch: Partial<typeof polls.$inferInsert>): Promise<PollRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(polls)
    .set(patch)
    .where(and(eq(polls.id, id), eq(polls.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function listDuePolls(db: Database, now = new Date()): Promise<PollRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(polls)
    .where(
      and(eq(polls.tenantId, tenantId), eq(polls.status, "active"), lte(polls.endsAt, now)),
    );
}

/** Replaces the member's votes. Returns false when the option is unknown. */
export async function castPollVote(db: DbTransaction, pollId: string, discordId: string, optionIds: string[]): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select()
    .from(polls)
    .where(and(eq(polls.id, pollId), eq(polls.tenantId, tenantId)));
  const poll = rows[0];
  if (!poll) return false;
  const valid = new Set(poll.options.map((option) => option.id));
  const chosen = [...new Set(optionIds)].filter((id) => valid.has(id));
  if (chosen.length === 0) return false;
  if (!poll.multipleChoice && chosen.length > 1) return false;

  await db.delete(pollVotes).where(and(eq(pollVotes.pollId, pollId), eq(pollVotes.discordId, discordId)));
  await db.insert(pollVotes).values(chosen.map((optionId) => ({ tenantId, pollId, discordId, optionId })));
  return true;
}

export async function getPollResults(db: Database, pollId: string): Promise<Record<string, number>> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ optionId: pollVotes.optionId, value: count() })
    .from(pollVotes)
    .where(and(eq(pollVotes.tenantId, tenantId), eq(pollVotes.pollId, pollId)))
    .groupBy(pollVotes.optionId);
  return Object.fromEntries(rows.map((row) => [row.optionId, row.value]));
}

export async function listPolls(
  db: Database,
  filters: { status?: PollRow["status"]; page: number; pageSize: number },
): Promise<{ items: PollRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = filters.status
    ? and(eq(polls.tenantId, tenantId), eq(polls.status, filters.status))
    : eq(polls.tenantId, tenantId);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(polls)
      .where(where)
      .orderBy(desc(polls.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(polls).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/* -------------------------------------------------------------------------- */
/* Events                                                                      */
/* -------------------------------------------------------------------------- */

export async function createEvent(
  db: DbExecutor,
  input: {
    guildId: string;
    channelId?: string | null;
    title: string;
    description?: string | null;
    location?: string | null;
    startsAt: Date;
    endsAt?: Date | null;
    createdBy: string;
    maxParticipants?: number | null;
  },
): Promise<EventRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(events)
    .values({
      tenantId,
      guildId: input.guildId,
      channelId: input.channelId ?? null,
      title: input.title,
      description: input.description ?? null,
      location: input.location ?? null,
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
      createdBy: input.createdBy,
      maxParticipants: input.maxParticipants ?? null,
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createEvent returned no row");
  return row;
}

export async function getEvent(db: Database, id: string): Promise<EventRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.events.findFirst({
      where: and(eq(events.id, id), eq(events.tenantId, tenantId)),
    })) ?? null
  );
}

/** Scheduled events that start between `from` and `to` and have no reminder yet. */
export async function listEventsStartingSoon(db: Database, from: Date, to: Date): Promise<EventRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(events)
    .where(
      and(
        eq(events.tenantId, tenantId),
        eq(events.status, "scheduled"),
        isNull(events.reminderSentAt),
        gte(events.startsAt, from),
        lte(events.startsAt, to),
      ),
    )
    .orderBy(asc(events.startsAt));
}

export async function updateEvent(db: DbExecutor, id: string, patch: Partial<typeof events.$inferInsert>): Promise<EventRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(events)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(events.id, id), eq(events.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function listEvents(
  db: Database,
  filters: { status?: EventRow["status"]; page: number; pageSize: number },
): Promise<{ items: EventRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = filters.status
    ? and(eq(events.tenantId, tenantId), eq(events.status, filters.status))
    : eq(events.tenantId, tenantId);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(events)
      .where(where)
      .orderBy(desc(events.startsAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(events).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/* -------------------------------------------------------------------------- */
/* Starboard                                                                   */
/* -------------------------------------------------------------------------- */

export async function getStarboardEntry(db: Database, sourceMessageId: string): Promise<StarboardEntryRow | null> {
  const tenantId = await requireTenantId(db);
  return (
    (await db.query.starboardEntries.findFirst({
      where: and(
        eq(starboardEntries.tenantId, tenantId),
        eq(starboardEntries.sourceMessageId, sourceMessageId),
      ),
    })) ?? null
  );
}

export async function upsertStarboardEntry(
  db: DbExecutor,
  input: { guildId: string; sourceChannelId: string; sourceMessageId: string; authorDiscordId: string; stars: number },
): Promise<StarboardEntryRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(starboardEntries)
    .values({ ...input, tenantId })
    .onConflictDoUpdate({
      target: [starboardEntries.tenantId, starboardEntries.sourceMessageId],
      set: { stars: input.stars, updatedAt: new Date() },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("upsertStarboardEntry returned no row");
  return row;
}

export async function listStarboard(db: Database, page: number, pageSize: number): Promise<{ items: StarboardEntryRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(starboardEntries)
      .where(eq(starboardEntries.tenantId, tenantId))
      .orderBy(desc(starboardEntries.stars))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(starboardEntries).where(eq(starboardEntries.tenantId, tenantId)),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

/* -------------------------------------------------------------------------- */
/* Roles, announcements, birthdays                                             */
/* -------------------------------------------------------------------------- */

export async function createRoleConfig(
  db: DbExecutor,
  input: {
    guildId: string;
    type: RoleConfigRow["type"];
    roleId: string;
    label: string;
    description?: string | null;
    emoji?: string | null;
    channelId?: string | null;
    messageId?: string | null;
    config?: Record<string, unknown>;
  },
): Promise<RoleConfigRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(roleConfig)
    .values({
      tenantId,
      guildId: input.guildId,
      type: input.type,
      roleId: input.roleId,
      label: input.label,
      description: input.description ?? null,
      emoji: input.emoji ?? null,
      channelId: input.channelId ?? null,
      messageId: input.messageId ?? null,
      config: input.config ?? {},
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createRoleConfig returned no row");
  return row;
}

export async function listRoleConfigs(db: Database, type?: RoleConfigRow["type"]): Promise<RoleConfigRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(roleConfig)
    .where(type ? and(eq(roleConfig.tenantId, tenantId), eq(roleConfig.type, type)) : eq(roleConfig.tenantId, tenantId))
    .orderBy(asc(roleConfig.label));
}

export async function findRoleConfigsForMessage(db: Database, messageId: string): Promise<RoleConfigRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(roleConfig)
    .where(
      and(eq(roleConfig.tenantId, tenantId), eq(roleConfig.messageId, messageId), eq(roleConfig.enabled, true)),
    );
}

export async function deleteRoleConfig(db: DbExecutor, id: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(roleConfig)
    .where(and(eq(roleConfig.id, id), eq(roleConfig.tenantId, tenantId)))
    .returning({ id: roleConfig.id });
  return rows.length > 0;
}

export async function createTemporaryRole(
  db: DbExecutor,
  input: { discordId: string; roleId: string; assignedBy: string; reason?: string | null; expiresAt: Date },
): Promise<TemporaryRoleRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(temporaryRoles)
    .values({ tenantId, discordId: input.discordId, roleId: input.roleId, assignedBy: input.assignedBy, reason: input.reason ?? null, expiresAt: input.expiresAt })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("createTemporaryRole returned no row");
  return row;
}

export async function listDueTemporaryRoles(db: Database, now = new Date()): Promise<TemporaryRoleRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(temporaryRoles)
    .where(
      and(
        eq(temporaryRoles.tenantId, tenantId),
        eq(temporaryRoles.status, "active"),
        lte(temporaryRoles.expiresAt, now),
      ),
    );
}

export async function endTemporaryRole(db: DbExecutor, id: string, status: "expired" | "removed"): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(temporaryRoles)
    .set({ status, endedAt: new Date() })
    .where(
      and(
        eq(temporaryRoles.tenantId, tenantId),
        eq(temporaryRoles.id, id),
        eq(temporaryRoles.status, "active"),
      ),
    )
    .returning({ id: temporaryRoles.id });
  return rows.length > 0;
}

export async function listTemporaryRoles(db: Database, discordId: string): Promise<TemporaryRoleRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(temporaryRoles)
    .where(and(eq(temporaryRoles.tenantId, tenantId), eq(temporaryRoles.discordId, discordId)))
    .orderBy(desc(temporaryRoles.createdAt));
}

export async function createAnnouncement(
  db: DbExecutor,
  input: { guildId: string; channelId: string; content: string; scheduledFor: Date; createdBy: string },
): Promise<ScheduledAnnouncementRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db.insert(scheduledAnnouncements).values({ ...input, tenantId }).returning();
  const row = rows[0];
  if (!row) throw new Error("createAnnouncement returned no row");
  return row;
}

export async function listDueAnnouncements(db: Database, now = new Date()): Promise<ScheduledAnnouncementRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(scheduledAnnouncements)
    .where(
      and(
        eq(scheduledAnnouncements.tenantId, tenantId),
        eq(scheduledAnnouncements.status, "pending"),
        lte(scheduledAnnouncements.scheduledFor, now),
      ),
    )
    .orderBy(asc(scheduledAnnouncements.scheduledFor));
}

export async function updateAnnouncement(
  db: DbExecutor,
  id: string,
  patch: Partial<typeof scheduledAnnouncements.$inferInsert>,
): Promise<ScheduledAnnouncementRow | null> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .update(scheduledAnnouncements)
    .set(patch)
    .where(and(eq(scheduledAnnouncements.id, id), eq(scheduledAnnouncements.tenantId, tenantId)))
    .returning();
  return rows[0] ?? null;
}

export async function listAnnouncements(
  db: Database,
  filters: { status?: ScheduledAnnouncementRow["status"]; page: number; pageSize: number },
): Promise<{ items: ScheduledAnnouncementRow[]; total: number }> {
  const tenantId = await requireTenantId(db);
  const where = filters.status
    ? and(eq(scheduledAnnouncements.tenantId, tenantId), eq(scheduledAnnouncements.status, filters.status))
    : eq(scheduledAnnouncements.tenantId, tenantId);
  const [rows, totalRow] = await Promise.all([
    db
      .select()
      .from(scheduledAnnouncements)
      .where(where)
      .orderBy(desc(scheduledAnnouncements.scheduledFor))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize),
    db.select({ value: count() }).from(scheduledAnnouncements).where(where),
  ]);
  return { items: rows, total: totalRow[0]?.value ?? 0 };
}

export async function setBirthday(db: DbExecutor, discordId: string, month: number, day: number, year: number | null): Promise<BirthdayRow> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .insert(memberBirthdays)
    .values({ tenantId, discordId, month, day, year })
    .onConflictDoUpdate({
      target: [memberBirthdays.tenantId, memberBirthdays.discordId],
      set: { month, day, year, updatedAt: new Date() },
    })
    .returning();
  const row = rows[0];
  if (!row) throw new Error("setBirthday returned no row");
  return row;
}

export async function listBirthdaysForDate(db: Database, month: number, day: number): Promise<BirthdayRow[]> {
  const tenantId = await requireTenantId(db);
  return db
    .select()
    .from(memberBirthdays)
    .where(
      and(
        eq(memberBirthdays.tenantId, tenantId),
        eq(memberBirthdays.month, month),
        eq(memberBirthdays.day, day),
      ),
    );
}

export async function deleteBirthday(db: DbExecutor, discordId: string): Promise<boolean> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(memberBirthdays)
    .where(and(eq(memberBirthdays.tenantId, tenantId), eq(memberBirthdays.discordId, discordId)))
    .returning({ discordId: memberBirthdays.discordId });
  return rows.length > 0;
}

/** Sum of every balance, used for the economy overview. */
export async function getEconomyTotals(db: Database): Promise<{ accounts: number; totalBalance: number }> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .select({ accounts: count(), totalBalance: sql<number>`coalesce(sum(${economyAccounts.balance}), 0)::bigint` })
    .from(economyAccounts)
    .where(eq(economyAccounts.tenantId, tenantId));
  return { accounts: rows[0]?.accounts ?? 0, totalBalance: Number(rows[0]?.totalBalance ?? 0) };
}
