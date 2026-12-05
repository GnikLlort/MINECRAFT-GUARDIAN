import { randomUUID } from "node:crypto";
import {
  deleteNotificationRoute,
  getNotificationRoute,
  listNotificationRoutes,
  requireTenantId,
  currentGuildId,
  currentTenantId,
  upsertNotificationRoute,
  writeAuditLog,
  type Database,
  type NotificationRouteRow,
} from "@guardian/database";
import { ValidationError, type Logger } from "@guardian/shared";
import {
  NOTIFICATION_CATEGORIES,
  getNotificationCategory,
  type NotificationCategoryDefinition,
} from "./categories.js";
import { buildEmbed } from "./format.js";
import type { NotificationService } from "./service.js";
import type { DbExecutor } from "@guardian/database";
import type { DispatchOutcome, DispatchRequest, EnqueueOutcome, NotificationDispatcher } from "./types.js";

const SNOWFLAKE = /^\d{17,20}$/;

/** One category as the dashboard shows it. */
export interface RouteState {
  category: string;
  group: NotificationCategoryDefinition["group"];
  label: string;
  description: string;
  sensitive: boolean;
  active: boolean;
  /** True when the owner has saved a route for this category. */
  configured: boolean;
  /** False only when a saved route is switched off. */
  enabled: boolean;
  /** The saved destination; null when the category is not configured. */
  channelId: string | null;
  updatedBy: string | null;
  updatedAt: Date | null;
}

export interface RouteUpdate {
  channelId: string | null;
  enabled: boolean;
}

export interface RouterAuditContext {
  ipAddress?: string | null;
}

export interface NotificationRouterOptions {
  db: Database;
  notifications: NotificationService;
  logger: Logger;
  /** How long a resolved route is cached. Changes take effect within this window. */
  cacheTtlMs?: number;
  now?: () => Date;
}

function toState(definition: NotificationCategoryDefinition, row: NotificationRouteRow | null): RouteState {
  return {
    category: definition.id,
    group: definition.group,
    label: definition.label,
    description: definition.description,
    sensitive: definition.sensitive,
    active: definition.active,
    configured: row !== null,
    enabled: row?.enabled ?? true,
    channelId: row?.channelId ?? null,
    updatedBy: row?.updatedBy ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

/**
 * Resolves the destination of every notification.
 *
 * Rules, in order:
 *   1. A saved route decides. Disabled means nothing is sent; a route without
 *      a channel means nothing is sent either. There is no fallback once the
 *      owner has configured a category.
 *   2. A category that was never configured uses the destination the producer
 *      passes as `fallbackChannelId` (the legacy setting or the channel of
 *      the entity the event belongs to).
 *   3. With no destination at all, sensitive categories are recorded as
 *      skipped so the gap is visible; the others are dropped silently.
 *
 * Routes are cached for a few seconds, so a change made in the dashboard
 * takes effect without restarting the bot or the worker.
 */
export class NotificationRouter implements NotificationDispatcher {
  private readonly cache = new Map<string, { row: NotificationRouteRow | null; expiresAt: number }>();
  private readonly cacheTtlMs: number;
  private readonly now: () => Date;

  constructor(private readonly options: NotificationRouterOptions) {
    this.cacheTtlMs = options.cacheTtlMs ?? 5_000;
    this.now = options.now ?? (() => new Date());
  }

  /** The catalog with the saved routes applied. */
  async routes(): Promise<RouteState[]> {
    const rows = await listNotificationRoutes(this.options.db);
    const byCategory = new Map(rows.map((row) => [row.category, row]));
    return NOTIFICATION_CATEGORIES.map((definition) => toState(definition, byCategory.get(definition.id) ?? null));
  }

  async get(category: string): Promise<RouteState> {
    const definition = this.requireCategory(category);
    return toState(definition, await this.route(definition.id));
  }

  /** Saves the destination and switch of one category. */
  async set(category: string, update: RouteUpdate, actorId: string, context: RouterAuditContext = {}): Promise<RouteState> {
    const definition = this.requireCategory(category);
    if (update.channelId !== null && !SNOWFLAKE.test(update.channelId)) {
      throw new ValidationError("The channel must be a Discord channel ID");
    }
    const before = await this.route(definition.id);
    const row = await upsertNotificationRoute(this.options.db, {
      category: definition.id,
      channelId: update.channelId,
      enabled: update.enabled,
      actorId,
    });
    this.cache.delete(await this.cacheKey(definition.id));
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "notification.route.updated",
      targetType: "notification_route",
      targetId: definition.id,
      result: "success",
      metadata: {
        previousChannelId: before?.channelId ?? null,
        channelId: update.channelId,
        enabled: update.enabled,
      },
      ipAddress: context.ipAddress ?? null,
    });
    return toState(definition, row);
  }

  /** Removes the saved route; the category returns to its legacy behaviour. */
  async reset(category: string, actorId: string, context: RouterAuditContext = {}): Promise<boolean> {
    const definition = this.requireCategory(category);
    const before = await this.route(definition.id);
    const removed = await deleteNotificationRoute(this.options.db, definition.id);
    this.cache.delete(await this.cacheKey(definition.id));
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "notification.route.reset",
      targetType: "notification_route",
      targetId: definition.id,
      result: "success",
      metadata: { previousChannelId: before?.channelId ?? null },
      ipAddress: context.ipAddress ?? null,
    });
    return removed;
  }

  async dispatch(request: DispatchRequest): Promise<DispatchOutcome> {
    const reserved = await this.enqueue(request, this.options.db);
    if (reserved.status !== "queued") return reserved;
    const delivered = await this.options.notifications.deliver(reserved.id);
    if (delivered) return { status: "sent", id: reserved.id, channelId: reserved.channelId };
    const state = await this.options.notifications.state(reserved.id);
    if (state === "failed") {
      const error = await this.options.notifications.failure(reserved.id);
      return { status: "failed", id: reserved.id, channelId: reserved.channelId, error };
    }
    return { status: "queued", id: reserved.id, channelId: reserved.channelId };
  }

  async enqueue(request: DispatchRequest, executor: DbExecutor): Promise<EnqueueOutcome> {
    const definition = this.requireCategory(request.category);
    const route = await this.route(definition.id);

    let channelId: string | null;
    if (route && !route.enabled) return { status: "disabled", id: null, channelId: null };
    if (request.channelOverride) channelId = request.channelOverride;
    else if (route) channelId = route.channelId;
    else channelId = request.fallbackChannelId ?? null;

    const base = {
      kind: request.kind ?? definition.id,
      category: definition.id,
      subject: request.subject ?? null,
      dedupeKey: request.dedupeKey,
      payload: request.payload,
      maxAttempts: request.maxAttempts,
    };

    if (!channelId) {
      if (!definition.sensitive) return { status: "unrouted", id: null, channelId: null };
      // Sensitive content with nowhere to go is recorded, never redirected.
      const id = await this.options.notifications.skip(
        base,
        "No destination channel is configured for this category",
        executor,
      );
      this.options.logger.warn({ category: definition.id, dedupeKey: request.dedupeKey }, "sensitive notification has no destination");
      return { status: "unrouted", id, channelId: null };
    }

    const result = await this.options.notifications.reserve({ ...base, channelId }, executor);
    if (!result.id) return { status: "deduplicated", id: null, channelId };
    return { status: "queued", id: result.id, channelId };
  }

  async deliver(id: string): Promise<boolean> {
    return this.options.notifications.deliver(id);
  }

  /**
   * Sends one clearly labelled test notification to the configured
   * destination. Works for a category that is switched off, because the
   * owner is asking for it explicitly; it still needs a channel.
   */
  async sendTest(
    category: string,
    actorId: string,
    context: RouterAuditContext = {},
  ): Promise<{ id: string; channelId: string; delivered: boolean }> {
    const definition = this.requireCategory(category);
    const route = await this.route(definition.id);
    const channelId = route ? route.channelId : null;
    if (!channelId) {
      throw new ValidationError("Choose a channel for this category before sending a test");
    }
    const result = await this.options.notifications.send({
      kind: `notification.test.${definition.id}`,
      category: definition.id,
      subject: "Test notification",
      dedupeKey: `test:${definition.id}:${randomUUID()}`,
      channelId,
      payload: {
        embeds: [
          buildEmbed({
            title: `Test: ${definition.label}`,
            description: `This is a test notification for **${definition.label}**. It was sent from the dashboard by <@${actorId}>.`,
            footer: "Minecraft Guardian · notification test",
          }),
        ],
        allowedMentions: { parse: [] },
      },
    });
    if (!result.id) throw new ValidationError("The test notification could not be created");
    await writeAuditLog(this.options.db, {
      actorId,
      actorType: "discord_user",
      action: "notification.test.sent",
      targetType: "notification_route",
      targetId: definition.id,
      result: result.delivered ? "success" : "failure",
      metadata: { channelId, deliveryId: result.id },
      ipAddress: context.ipAddress ?? null,
    });
    return { id: result.id, channelId, delivered: result.delivered };
  }

  /** Drops this tenant’s cached routes, or all routes when no tenant is scoped. */
  invalidate(): void {
    const tenantId = currentTenantId();
    if (!tenantId) return this.cache.clear();
    for (const key of this.cache.keys()) {
      if (JSON.parse(key)[0] === tenantId) this.cache.delete(key);
    }
  }

  private requireCategory(category: string): NotificationCategoryDefinition {
    const definition = getNotificationCategory(category);
    if (!definition) throw new ValidationError(`Unknown notification category: ${category}`);
    return definition;
  }

  private async cacheKey(category: string): Promise<string> {
    return JSON.stringify([await requireTenantId(this.options.db), currentGuildId(), category]);
  }

  private async route(category: string): Promise<NotificationRouteRow | null> {
    const now = this.now().getTime();
    const key = await this.cacheKey(category);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) return cached.row;
    const row = await getNotificationRoute(this.options.db, category);
    this.cache.set(key, { row, expiresAt: now + this.cacheTtlMs });
    return row;
  }
}
