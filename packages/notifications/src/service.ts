import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import {
  countDeliveriesByStatus,
  getTenantById,
  listNotificationDeliveries,
  notificationDeliveries,
  requireTenantId,
  type Database,
  type DbExecutor,
  type DeliveryFilters,
  type NotificationDeliveryRow,
} from "@guardian/database";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  ValidationError,
  type DiscordGateway,
  type DiscordMessagePayload,
  type Logger,
} from "@guardian/shared";
import type { DispatchOutcome, DispatchRequest, EnqueueOutcome, NotificationDispatcher } from "./types.js";

export interface NotificationRequest {
  /** Logical event type, for example "minecraft.offline". */
  kind: string;
  /**
   * Unique key for this logical notification. Sending the same key twice
   * results in exactly one delivery.
   */
  dedupeKey: string;
  channelId: string;
  payload: DiscordMessagePayload;
  /** Catalog category; null on rows written before categories existed. */
  category?: string | null;
  /** What the notification is about, for example a server or case number. */
  subject?: string | null;
  /** Attempt budget for this row. Defaults to the service limit. */
  maxAttempts?: number;
}

export interface NotificationResult {
  /** Delivery row ID, or null when the key had already been used. */
  id: string | null;
  deduplicated: boolean;
  delivered: boolean;
}

/** How one delivery attempt ended. */
export type DeliveryState = "sent" | "pending" | "failed" | "skipped" | "busy" | "missing";

export interface NotificationServiceOptions {
  /** First retry delay; doubles per attempt up to `maxDelayMs`. */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** How long a process may hold a row while it is delivering it. */
  leaseMs?: number;
  now?: () => Date;
}

/** A delivery row as shown in the dashboard: never the message payload. */
export interface DeliverySummary {
  id: string;
  category: string | null;
  kind: string;
  subject: string | null;
  channelId: string | null;
  status: NotificationDeliveryRow["status"];
  attempts: number;
  maxAttempts: number;
  errorMessage: string | null;
  /** Title of the first embed, when there is one. */
  summary: string | null;
  createdAt: Date;
  sentAt: Date | null;
  nextAttemptAt: Date | null;
}

export function deliverySummary(row: NotificationDeliveryRow): DeliverySummary {
  const payload = row.payload as { embeds?: { title?: unknown }[] };
  const title = Array.isArray(payload.embeds) ? payload.embeds[0]?.title : undefined;
  return {
    id: row.id,
    category: row.category,
    kind: row.kind,
    subject: row.subject,
    channelId: row.channelId,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    errorMessage: row.errorMessage,
    summary: typeof title === "string" ? title.slice(0, 200) : null,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
    nextAttemptAt: row.nextAttemptAt,
  };
}

/**
 * Notification outbox.
 *
 * `send` reserves the de-duplication key (unique index) and attempts immediate
 * delivery. A transient failure leaves the row pending with a backoff time;
 * the worker's `notifications` queue retries it. A deleted or forbidden
 * channel fails the row immediately: it will not recover on its own.
 *
 * While a row is being delivered it is leased (`lockedUntil`), so two
 * processes never send the same notification twice.
 */
export class NotificationService implements NotificationDispatcher {
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly leaseMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly db: Database,
    private readonly discord: DiscordGateway,
    private readonly logger: Logger,
    private readonly maxAttempts = 5,
    options: NotificationServiceOptions = {},
  ) {
    this.baseDelayMs = options.baseDelayMs ?? 10_000;
    this.maxDelayMs = options.maxDelayMs ?? 15 * 60_000;
    this.leaseMs = options.leaseMs ?? 60_000;
    this.now = options.now ?? (() => new Date());
  }

  /** The attempt budget applied to new rows. */
  get attemptLimit(): number {
    return this.maxAttempts;
  }

  async send(request: NotificationRequest): Promise<NotificationResult> {
    const reserved = await this.reserve(request, this.db);
    if (!reserved.id) return { id: null, deduplicated: true, delivered: false };
    const delivered = await this.deliver(reserved.id);
    return { id: reserved.id, deduplicated: false, delivered };
  }

  /**
   * Reserves the de-duplication key and stores the notification without
   * delivering it. Runs on `executor`, so a caller can reserve the row in
   * the same transaction as the event it describes.
   */
  async reserve(request: NotificationRequest, executor: DbExecutor = this.db): Promise<{ id: string | null; deduplicated: boolean }> {
    const tenantId = await requireTenantId(executor);
    const rows = await executor
      .insert(notificationDeliveries)
      .values({
        tenantId,
        dedupeKey: request.dedupeKey,
        kind: request.kind,
        category: request.category ?? null,
        subject: request.subject ?? null,
        channelId: request.channelId,
        payload: request.payload as unknown as Record<string, unknown>,
        maxAttempts: request.maxAttempts ?? this.maxAttempts,
      })
      .onConflictDoNothing()
      .returning({ id: notificationDeliveries.id });
    const row = rows[0];
    if (!row) {
      this.logger.debug({ dedupeKey: request.dedupeKey, kind: request.kind }, "notification deduplicated");
      return { id: null, deduplicated: true };
    }
    return { id: row.id, deduplicated: false };
  }

  /**
   * Records a notification that was deliberately not delivered, so the owner
   * can see it in the history. The dedupe key still applies.
   */
  async skip(
    request: Omit<NotificationRequest, "channelId"> & { channelId?: string | null },
    reason: string,
    executor: DbExecutor = this.db,
  ): Promise<string | null> {
    const tenantId = await requireTenantId(executor);
    const rows = await executor
      .insert(notificationDeliveries)
      .values({
        tenantId,
        dedupeKey: request.dedupeKey,
        kind: request.kind,
        category: request.category ?? null,
        subject: request.subject ?? null,
        channelId: request.channelId ?? null,
        payload: request.payload as unknown as Record<string, unknown>,
        status: "skipped",
        errorMessage: reason.slice(0, 500),
        maxAttempts: request.maxAttempts ?? this.maxAttempts,
      })
      .onConflictDoNothing()
      .returning({ id: notificationDeliveries.id });
    return rows[0]?.id ?? null;
  }

  /**
   * Direct dispatch: the caller already knows the destination and no category
   * routing is involved. `channelOverride` wins over `fallbackChannelId`.
   */
  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const reserved = await this.enqueue(request, this.db);
    if (reserved.status === "queued") {
      const state = await this.attempt(reserved.id);
      if (state === "sent") return { status: "sent", id: reserved.id, channelId: reserved.channelId };
      if (state === "failed") {
        return { status: "failed", id: reserved.id, channelId: reserved.channelId, error: await this.failure(reserved.id) };
      }
      return { status: "queued", id: reserved.id, channelId: reserved.channelId };
    }
    return reserved;
  }

  async enqueue(request: DispatchRequest, executor: DbExecutor = this.db): Promise<EnqueueOutcome> {
    const channelId = request.channelOverride ?? request.fallbackChannelId ?? null;
    if (!channelId) return { status: "unrouted", id: null, channelId: null };
    const result = await this.reserve(
      {
        kind: request.kind ?? request.category,
        category: request.category,
        subject: request.subject ?? null,
        dedupeKey: request.dedupeKey,
        channelId,
        payload: request.payload,
        maxAttempts: request.maxAttempts,
      },
      executor,
    );
    if (!result.id) return { status: "deduplicated", id: null, channelId };
    return { status: "queued", id: result.id, channelId };
  }

  /**
   * Attempts delivery of one row. Returns true when the message was sent, or
   * when there was nothing left to do (unknown or skipped row).
   */
  async deliver(deliveryId: string): Promise<boolean> {
    const state = await this.attempt(deliveryId);
    return state === "sent" || state === "skipped" || state === "missing";
  }

  /** The state a delivery row is in right now. */
  async state(deliveryId: string): Promise<DeliveryState> {
    const tenantId = await requireTenantId(this.db);
    const row = await this.db.query.notificationDeliveries.findFirst({
      where: and(eq(notificationDeliveries.id, deliveryId), eq(notificationDeliveries.tenantId, tenantId)),
      columns: { status: true },
    });
    if (!row) return "missing";
    return row.status;
  }

  /** The last error of a delivery, or null. */
  async failure(deliveryId: string): Promise<string | null> {
    const tenantId = await requireTenantId(this.db);
    const row = await this.db.query.notificationDeliveries.findFirst({
      where: and(eq(notificationDeliveries.id, deliveryId), eq(notificationDeliveries.tenantId, tenantId)),
      columns: { errorMessage: true },
    });
    return row?.errorMessage ?? null;
  }

  /** One delivery attempt, with the state the row ended in. */
  private async attempt(deliveryId: string): Promise<DeliveryState> {
    const tenantId = await requireTenantId(this.db);
    const row = await this.db.query.notificationDeliveries.findFirst({
      where: and(eq(notificationDeliveries.id, deliveryId), eq(notificationDeliveries.tenantId, tenantId)),
    });
    if (!row) return "missing";
    if (row.status === "sent" || row.status === "skipped") return row.status;
    // "failed" is terminal until an explicit manual retry resets it.
    if (row.status === "failed") return "failed";
    const tenant = await getTenantById(this.db, tenantId);
    if (!tenant || tenant.status !== "active") return "pending";
    const maxAttempts = Math.max(1, row.maxAttempts);
    if (row.attempts >= maxAttempts || !row.channelId) return "failed";

    const now = this.now();
    // Claim the lease. A row that another process is delivering right now, or
    // whose budget ran out in the meantime, is left alone.
    const claimed = await this.db
      .update(notificationDeliveries)
      .set({ lockedUntil: new Date(now.getTime() + this.leaseMs), lastAttemptAt: now, updatedAt: now })
      .where(
        and(
          eq(notificationDeliveries.id, deliveryId),
          eq(notificationDeliveries.tenantId, tenantId),
          eq(notificationDeliveries.status, "pending"),
          lt(notificationDeliveries.attempts, maxAttempts),
          or(isNull(notificationDeliveries.lockedUntil), lt(notificationDeliveries.lockedUntil, now)),
        ),
      )
      .returning({ id: notificationDeliveries.id });
    if (claimed.length === 0) return "busy";

    const attempts = row.attempts + 1;
    try {
      // Resolve the channel through the tenant-scoped gateway immediately before sending.
      // Discord message endpoints accept IDs from any guild the bot belongs to.
      if ((await this.discord.getGuild()).id !== tenant.guildId || !(await this.discord.getChannel(row.channelId))) {
        throw new NotFoundError("Notification channel is unavailable in this server");
      }
      const messageId = await this.discord.sendChannelMessage(
        row.channelId,
        row.payload as unknown as DiscordMessagePayload,
      );
      await this.db
        .update(notificationDeliveries)
        .set({
          status: "sent",
          messageId,
          sentAt: this.now(),
          attempts,
          errorMessage: null,
          nextAttemptAt: null,
          lockedUntil: null,
          updatedAt: this.now(),
        })
        .where(eq(notificationDeliveries.id, row.id));
      return "sent";
    } catch (error) {
      // A deleted or forbidden channel will not recover by waiting.
      const permanent =
        error instanceof NotFoundError ||
        error instanceof ForbiddenError ||
        error instanceof ValidationError ||
        attempts >= maxAttempts;
      const retryAt = permanent ? null : this.nextAttemptAt(attempts, error, now);
      await this.db
        .update(notificationDeliveries)
        .set({
          status: permanent ? "failed" : "pending",
          attempts,
          errorMessage: error instanceof Error ? error.message.slice(0, 500) : "Unknown error",
          nextAttemptAt: retryAt,
          lockedUntil: null,
          updatedAt: this.now(),
        })
        .where(eq(notificationDeliveries.id, row.id));
      this.logger.warn({ err: error, deliveryId: row.id, attempts, permanent, retryAt }, "notification delivery failed");
      return permanent ? "failed" : "pending";
    }
  }

  /**
   * Retries pending deliveries whose backoff has elapsed. Returns the number
   * of rows attempted.
   */
  async deliverPending(limit = 50): Promise<number> {
    const tenantId = await requireTenantId(this.db);
    const now = this.now();
    const rows = await this.db
      .select({ id: notificationDeliveries.id })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.status, "pending"),
          eq(notificationDeliveries.tenantId, tenantId),
          lt(notificationDeliveries.attempts, notificationDeliveries.maxAttempts),
          or(isNull(notificationDeliveries.nextAttemptAt), lt(notificationDeliveries.nextAttemptAt, now)),
          or(isNull(notificationDeliveries.lockedUntil), lt(notificationDeliveries.lockedUntil, now)),
          // Give the immediate attempt a moment before retrying.
          lt(notificationDeliveries.createdAt, new Date(now.getTime() - 10_000)),
        ),
      )
      .orderBy(asc(notificationDeliveries.createdAt))
      .limit(limit);
    let attempted = 0;
    for (const row of rows) {
      await this.deliver(row.id);
      attempted += 1;
    }
    return attempted;
  }

  /**
   * Manual retry from the dashboard. Only rows that were not delivered can be
   * retried; the attempt counter is kept and the budget extended, so the
   * history still shows how often delivery was tried.
   */
  async retry(deliveryId: string): Promise<{ id: string; delivered: boolean }> {
    const tenantId = await requireTenantId(this.db);
    const row = await this.db.query.notificationDeliveries.findFirst({
      where: and(eq(notificationDeliveries.id, deliveryId), eq(notificationDeliveries.tenantId, tenantId)),
    });
    if (!row) throw new NotFoundError("Notification not found");
    if (row.status === "sent" || row.status === "skipped") {
      throw new ConflictError("This notification does not need a retry");
    }
    const now = this.now();
    const claimed = await this.db
      .update(notificationDeliveries)
      .set({
        status: "pending",
        nextAttemptAt: null,
        lockedUntil: null,
        errorMessage: null,
        maxAttempts: row.attempts + this.maxAttempts,
        updatedAt: now,
      })
      .where(
        and(
          eq(notificationDeliveries.id, deliveryId),
          eq(notificationDeliveries.tenantId, tenantId),
          inArray(notificationDeliveries.status, ["pending", "failed"]),
          or(isNull(notificationDeliveries.lockedUntil), lt(notificationDeliveries.lockedUntil, now)),
        ),
      )
      .returning({ id: notificationDeliveries.id });
    if (claimed.length === 0) throw new ConflictError("This notification is being delivered right now");
    const delivered = await this.deliver(deliveryId);
    return { id: deliveryId, delivered };
  }

  history(filters: DeliveryFilters): Promise<{ items: NotificationDeliveryRow[]; total: number }> {
    return listNotificationDeliveries(this.db, filters);
  }

  summary(since: Date, category?: string): Promise<Record<string, number>> {
    return countDeliveriesByStatus(this.db, since, category);
  }

  /** Exponential backoff with a little jitter; honours Discord's Retry-After. */
  private nextAttemptAt(attempts: number, error: unknown, now: Date): Date {
    const exponential = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.max(0, attempts - 1));
    const jitter = Math.floor(Math.random() * Math.min(5_000, Math.max(1, exponential / 5)));
    let delay = exponential + jitter;
    if (error instanceof RateLimitError) {
      delay = Math.max(delay, error.retryAfterSeconds * 1000);
    }
    return new Date(now.getTime() + delay);
  }
}

/** Marks old sent/failed deliveries for cleanup. */
export async function pruneNotificationDeliveries(db: DbExecutor, cutoff: Date): Promise<number> {
  const tenantId = await requireTenantId(db);
  const rows = await db
    .delete(notificationDeliveries)
    .where(and(eq(notificationDeliveries.tenantId, tenantId), sql`${notificationDeliveries.status} <> 'pending'`, lt(notificationDeliveries.createdAt, cutoff)))
    .returning({ id: notificationDeliveries.id });
  return rows.length;
}
