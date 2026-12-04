import {
  BalanceLimitError,
  DAILY_COOLDOWN_MS,
  InsufficientFundsError,
  WEEKLY_COOLDOWN_MS,
  addInventoryItem,
  applyTransaction,
  createShopItem,
  decrementStock,
  ensureEconomyAccount,
  getEconomyAccount,
  getEconomyLeaderboard,
  getEconomyTotals,
  getShopItem,
  incrementStock,
  listInventory,
  listShopItems,
  listTransactions,
  lockAccount,
  removeInventoryItem,
  setClaimTimestamp,
  writeAuditLog,
  type Database,
  type EconomyAccountRow,
  type EconomyTransactionRow,
  type InventoryItemRow,
  type SettingsRepository,
  type ShopItemRow,
} from "@guardian/database";
import {
  ConflictError,
  ExternalServiceError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  type DiscordGateway,
  type Logger,
} from "@guardian/shared";
import { COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, type CommunityConfig } from "./config.js";

export interface EconomyServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  logger: Logger;
  guildId: string;
}

const MAX_AMOUNT = 1_000_000_000_000;

function assertAmount(value: unknown, label = "Amount"): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_AMOUNT) {
    throw new ValidationError(`${label} must be a whole number between 0 and ${MAX_AMOUNT}`);
  }
}

/** Runs an economy transaction and translates the repository errors into app errors. */
async function runEconomy<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof InsufficientFundsError) throw new ConflictError("Insufficient balance");
    if (error instanceof BalanceLimitError) throw new ValidationError(`The maximum balance of ${error.limit} would be exceeded`);
    throw error;
  }
}

/** `floor(amount * bps / 10000)` without ever leaving the safe-integer range. */
export function feeFor(amount: number, bps: number): number {
  return Math.floor(amount / 10_000) * bps + Math.floor(((amount % 10_000) * bps) / 10_000);
}

export interface TransferResult {
  from: EconomyAccountRow;
  to: EconomyAccountRow;
  amount: number;
  fee: number;
  duplicate: boolean;
}

/**
 * Virtual currency.
 *
 * Rules enforced here:
 *   - every amount is a whole number; no floating point value is ever stored;
 *   - every balance change runs inside a database transaction and is recorded
 *     as a ledger row with a unique idempotency key;
 *   - a balance can never go below zero or above the schema maximum;
 *   - this is not real money: there are no payments, deposits or cash-outs.
 */
export class EconomyService {
  constructor(private readonly options: EconomyServiceOptions) {}

  getConfig(): Promise<CommunityConfig> {
    return this.options.settings.get(COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, CommunityConfigSchema.parse(undefined));
  }

  private async requireEnabled(): Promise<CommunityConfig> {
    const config = await this.getConfig();
    if (!config.economy.enabled) throw new ValidationError("The economy is disabled");
    return config;
  }

  async balance(discordId: string): Promise<EconomyAccountRow> {
    return ensureEconomyAccount(this.options.db, discordId);
  }

  getAccount(discordId: string): Promise<EconomyAccountRow | null> {
    return getEconomyAccount(this.options.db, discordId);
  }

  leaderboard(limit = 25): Promise<EconomyAccountRow[]> {
    return getEconomyLeaderboard(this.options.db, limit);
  }

  totals(): Promise<{ accounts: number; totalBalance: number }> {
    return getEconomyTotals(this.options.db);
  }

  transactions(discordId: string, page = 1, pageSize = 25): Promise<{ items: EconomyTransactionRow[]; total: number }> {
    return listTransactions(this.options.db, { discordId, page, pageSize });
  }

  /** Credits an account. Used by rewards and refunds. */
  async credit(input: {
    discordId: string;
    amount: number;
    type: "daily" | "weekly" | "reward" | "refund" | "admin_adjust";
    idempotencyKey: string;
    createdBy: string;
    reason?: string;
  }): Promise<{ account: EconomyAccountRow; duplicate: boolean }> {
    assertAmount(input.amount);
    const result = await runEconomy(() =>
      this.options.db.transaction((tx) => applyTransaction(tx, { ...input, amount: input.amount, reason: input.reason ?? null })),
    );
    return { account: result.account, duplicate: result.duplicate };
  }

  /** Debits an account. Throws when the balance is insufficient. */
  async debit(input: {
    discordId: string;
    amount: number;
    type: "shop_purchase" | "admin_adjust";
    idempotencyKey: string;
    createdBy: string;
    reason?: string;
    referenceType?: string;
    referenceId?: string;
  }): Promise<{ account: EconomyAccountRow; duplicate: boolean }> {
    assertAmount(input.amount);
    const result = await runEconomy(() =>
      this.options.db.transaction((tx) =>
        applyTransaction(tx, {
          ...input,
          amount: -input.amount,
          reason: input.reason ?? null,
          referenceType: input.referenceType ?? null,
          referenceId: input.referenceId ?? null,
        }),
      ),
    );
    return { account: result.account, duplicate: result.duplicate };
  }

  /**
   * Moves currency between two members. The sender pays `amount + fee`; the
   * receiver gets `amount`. Both ledger rows are written in one transaction.
   */
  async transfer(input: { fromId: string; toId: string; amount: number; idempotencyKey: string }): Promise<TransferResult> {
    const config = await this.requireEnabled();
    assertAmount(input.amount, "Transfer amount");
    if (input.amount === 0) throw new ValidationError("Transfer amount must be greater than zero");
    if (input.fromId === input.toId) throw new ValidationError("You cannot transfer to yourself");
    const fee = feeFor(input.amount, config.economy.transferFeeBps);

    return runEconomy(() =>
      this.options.db.transaction(async (tx) => {
        // Lock both accounts in a fixed order so opposite transfers cannot deadlock.
        const ordered = input.fromId < input.toId;
        const first = ordered ? input.fromId : input.toId;
        const second = ordered ? input.toId : input.fromId;
        await ensureEconomyAccount(tx, first);
        await lockAccount(tx, first);
        await ensureEconomyAccount(tx, second);
        await lockAccount(tx, second);

        const out = await applyTransaction(tx, {
          discordId: input.fromId,
          type: "transfer_out",
          amount: -(input.amount + fee),
          counterpartyDiscordId: input.toId,
          idempotencyKey: `${input.idempotencyKey}:out`,
          createdBy: input.fromId,
          reason: "Member transfer",
        });
        if (out.duplicate) {
          const to = await ensureEconomyAccount(tx, input.toId);
          return { from: out.account, to, amount: input.amount, fee, duplicate: true };
        }
        const incoming = await applyTransaction(tx, {
          discordId: input.toId,
          type: "transfer_in",
          amount: input.amount,
          counterpartyDiscordId: input.fromId,
          idempotencyKey: `${input.idempotencyKey}:in`,
          createdBy: input.fromId,
          reason: "Member transfer",
        });
        return { from: out.account, to: incoming.account, amount: input.amount, fee, duplicate: false };
      }),
    );
  }

  async claim(input: { discordId: string; kind: "daily" | "weekly"; now?: Date }): Promise<{ account: EconomyAccountRow; amount: number }> {
    const config = await this.requireEnabled();
    const now = input.now ?? new Date();
    const amount: number = input.kind === "daily" ? config.economy.dailyAmount : config.economy.weeklyAmount;
    return runEconomy(() =>
      this.options.db.transaction(async (tx) => {
        await ensureEconomyAccount(tx, input.discordId);
        const claimed = await setClaimTimestamp(tx, input.discordId, input.kind === "daily" ? "lastDailyAt" : "lastWeeklyAt", now);
        if (!claimed) {
          const cooldown = input.kind === "daily" ? DAILY_COOLDOWN_MS : WEEKLY_COOLDOWN_MS;
          throw new RateLimitError(
            Math.ceil(cooldown / 1000),
            input.kind === "daily" ? "Your daily reward is not ready yet" : "Your weekly reward is not ready yet",
          );
        }
        const result = await applyTransaction(tx, {
          discordId: input.discordId,
          type: input.kind,
          amount,
          idempotencyKey: `${input.kind}:${input.discordId}:${now.toISOString().slice(0, 10)}`,
          createdBy: `system:${input.kind}`,
          reason: `${input.kind} reward`,
        });
        return { account: result.account, amount };
      }),
    );
  }

  listShop(enabledOnly = true): Promise<ShopItemRow[]> {
    return listShopItems(this.options.db, enabledOnly);
  }

  inventory(discordId: string): Promise<(InventoryItemRow & { item: ShopItemRow })[]> {
    return listInventory(this.options.db, discordId);
  }

  async createShopItem(
    input: { name: string; description?: string; price: number; type: ShopItemRow["type"]; roleId?: string | null; stock?: number | null },
    actorId: string,
  ): Promise<ShopItemRow> {
    assertAmount(input.price, "Price");
    if (input.type === "role" && !input.roleId) throw new ValidationError("A role item needs a role ID");
    if (input.stock != null && (!Number.isInteger(input.stock) || input.stock < 0)) {
      throw new ValidationError("Stock must be a whole number");
    }
    const item = await createShopItem(this.options.db, input);
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "economy.shop_item_created",
      targetType: "shop_item",
      targetId: item.id,
      result: "success",
      metadata: { name: item.name, price: item.price, type: item.type },
    });
    return item;
  }

  /**
   * Buys an item. The balance change, the stock decrement and the inventory
   * entry are one transaction. A role is granted after the commit; if Discord
   * rejects the role grant the payment is refunded with a compensating
   * transaction.
   *
   * `idempotencyKey` must be unique per purchase attempt, so a retry after a
   * refund is treated as a new purchase rather than as a duplicate.
   */
  async purchase(input: { discordId: string; itemId: string; idempotencyKey: string }): Promise<{ account: EconomyAccountRow; item: ShopItemRow }> {
    await this.requireEnabled();
    const { db, discord } = this.options;
    const item = await getShopItem(db, input.itemId);
    if (!item || !item.enabled) throw new NotFoundError("Item not found");

    const result = await runEconomy(() =>
      db.transaction(async (tx) => {
        const paid = await applyTransaction(tx, {
          discordId: input.discordId,
          type: "shop_purchase",
          amount: -item.price,
          idempotencyKey: input.idempotencyKey,
          createdBy: input.discordId,
          reason: `Purchase: ${item.name}`,
          referenceType: "shop_item",
          referenceId: item.id,
        });
        if (paid.duplicate) return { account: paid.account, duplicate: true };
        if (!(await decrementStock(tx, item.id))) throw new ConflictError("Item is out of stock");
        await addInventoryItem(tx, input.discordId, item.id, 1);
        return { account: paid.account, duplicate: false };
      }),
    );

    if (!result.duplicate && item.type === "role" && item.roleId) {
      try {
        await discord.addMemberRole(input.discordId, item.roleId, `Guardian shop purchase: ${item.name}`.slice(0, 512));
      } catch (error) {
        this.options.logger.error({ err: error, discordId: input.discordId, itemId: item.id }, "shop role grant failed; refunding");
        // Undo the sale completely: inventory entry, stock and payment.
        await this.options.db.transaction(async (tx) => {
          await removeInventoryItem(tx, input.discordId, item.id, 1);
          await incrementStock(tx, item.id);
        });
        await this.credit({
          discordId: input.discordId,
          amount: item.price,
          type: "refund",
          idempotencyKey: `refund:${input.idempotencyKey}`,
          createdBy: "system:shop",
          reason: `Refund: role could not be granted for ${item.name}`,
        });
        throw new ExternalServiceError("The role could not be granted; your balance was refunded");
      }
    }
    return { account: result.account, item };
  }

  /** Staff balance adjustment. The caller must have checked `economy.manage`. */
  async adminAdjust(input: { discordId: string; amount: number; reason: string; actorId: string; idempotencyKey: string }): Promise<EconomyAccountRow> {
    if (!Number.isSafeInteger(input.amount) || input.amount === 0 || Math.abs(input.amount) > MAX_AMOUNT) {
      throw new ValidationError("Adjustment must be a non-zero whole number");
    }
    if (input.reason.trim().length < 3) throw new ValidationError("A reason is required");
    const result = await runEconomy(() =>
      this.options.db.transaction((tx) =>
        applyTransaction(tx, {
          discordId: input.discordId,
          type: "admin_adjust",
          amount: input.amount,
          idempotencyKey: input.idempotencyKey,
          createdBy: input.actorId,
          reason: input.reason,
        }),
      ),
    );
    await writeAuditLog(this.options.db, {
      actorId: input.actorId,
      actorType: "discord_user",
      action: "economy.admin_adjust",
      targetType: "user",
      targetId: input.discordId,
      result: "success",
      metadata: { amount: input.amount, reason: input.reason, balanceAfter: result.account.balance },
    });
    return result.account;
  }
}
