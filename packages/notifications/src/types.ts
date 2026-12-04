import type { DbExecutor } from "@guardian/database";
import type { DiscordMessagePayload } from "@guardian/shared";

/**
 * A notification to route. Producers never choose a channel themselves: they
 * name a category and the router resolves the destination.
 */
export interface DispatchRequest {
  /** Catalog category, for example "minecraft.offline". */
  category: string;
  /**
   * Unique key for this logical notification. Sending the same key twice
   * results in exactly one delivery.
   */
  dedupeKey: string;
  payload: DiscordMessagePayload;
  /**
   * Destination used only when the category has never been configured in the
   * dashboard: the legacy setting, or the channel of the entity the event
   * belongs to (a giveaway, a poll, a ticket).
   */
  fallbackChannelId?: string | null;
  /**
   * Destination of one specific entity (a monitored server) that takes
   * precedence over the category route. The category switch still applies.
   */
  channelOverride?: string | null;
  /** What the notification is about, shown in the history. */
  subject?: string | null;
  /** Event kind stored with the delivery; defaults to the category. */
  kind?: string;
  /** Attempt budget for this delivery. */
  maxAttempts?: number;
}

/** Result of reserving a notification, before any delivery attempt. */
export type EnqueueOutcome =
  /** Accepted; `id` is the delivery row. */
  | { status: "queued"; id: string; channelId: string }
  /** The key had already been used; nothing new was created. */
  | { status: "deduplicated"; id: null; channelId: string | null }
  /** The category is switched off. Nothing is recorded. */
  | { status: "disabled"; id: null; channelId: null }
  /**
   * No destination. Sensitive categories leave a `skipped` delivery row so
   * the gap is visible; `id` is null for the others.
   */
  | { status: "unrouted"; id: string | null; channelId: null };

export type DispatchOutcome =
  | { status: "sent"; id: string; channelId: string }
  /** Accepted and waiting for an automatic retry. */
  | { status: "queued"; id: string; channelId: string }
  /** Delivery failed permanently (deleted or forbidden channel, budget used up). */
  | { status: "failed"; id: string; channelId: string; error: string | null }
  | { status: "deduplicated"; id: null; channelId: string | null }
  | { status: "disabled"; id: null; channelId: null }
  | { status: "unrouted"; id: string | null; channelId: null };

/**
 * What every producer depends on. `NotificationRouter` resolves
 * destinations; `NotificationService` implements the same contract for
 * callers that already know the channel.
 */
export interface NotificationDispatcher {
  /** Resolves the destination, records the notification and tries to deliver it. */
  dispatch(request: DispatchRequest): Promise<DispatchOutcome>;
  /**
   * Records the notification in the caller's transaction without delivering
   * it. The row becomes visible to the retry worker only when the
   * transaction commits, so an event and its notification cannot be lost
   * apart.
   */
  enqueue(request: DispatchRequest, executor: DbExecutor): Promise<EnqueueOutcome>;
  /** Attempts delivery of a recorded notification. */
  deliver(id: string): Promise<boolean>;
}
