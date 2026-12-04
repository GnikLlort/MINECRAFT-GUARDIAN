import { z } from "zod";
import { listServers, type Database } from "@guardian/database";
import { deliverySummary, getNotificationCategory, isNotificationCategory, type RouteState } from "@guardian/notifications";
import { AppError } from "@guardian/shared";
import {
  clientIp,
  guard,
  handle,
  isResponse,
  json,
  parseUuid,
  queryInt,
  queryString,
  readJson,
  type RouteDeps,
} from "../http.js";
import { enforceRateLimit, mutationRateLimiters } from "../request.js";

const SNOWFLAKE = /^\d{17,20}$/;

/** Rate-limit key: one bucket per signed-in account and address. */
function limitKey(request: Request, deps: RouteDeps, discordId: string): string {
  return `${discordId}:${clientIp(request, deps) ?? "local"}`;
}

/**
 * How many monitored servers have their own channel for a Minecraft
 * category. Those channels take precedence over the category route.
 */
export async function overrideCounts(db: Database): Promise<Record<string, number>> {
  const { items } = await listServers(db, { page: 1, pageSize: 500 });
  const counts: Record<string, number> = {};
  const bump = (category: string, channelId: string | null): void => {
    if (!channelId) return;
    counts[category] = (counts[category] ?? 0) + 1;
  };
  for (const server of items) {
    bump("minecraft.offline", server.offlineChannelId ?? server.notificationChannelId);
    bump("minecraft.recovery", server.recoveryChannelId ?? server.notificationChannelId);
    bump("minecraft.error", server.errorChannelId ?? server.notificationChannelId);
    bump("minecraft.maintenance", server.maintenanceChannelId ?? server.notificationChannelId);
    if (server.notifyOnStatusUpdate) bump("minecraft.status_update", server.offlineChannelId ?? server.notificationChannelId);
  }
  return counts;
}

function requireCategory(value: string): string {
  if (!isNotificationCategory(value)) {
    throw new AppError("VALIDATION", `Unknown notification category "${value}"`, { expose: true });
  }
  return value;
}

/** `GET /api/notifications/routes` — every category with its route and the channels it can use. */
export function handleListRoutes(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage" });
    if (isResponse(guarded)) return guarded;
    const { dispatcher, channelDirectory } = deps.services;
    const [routes, snapshot, overrides] = await Promise.all([
      dispatcher.routes(),
      channelDirectory.snapshot(),
      overrideCounts(deps.services.database.db),
    ]);
    return json({
      routes: routes.map((route) => ({ ...route, overrideCount: overrides[route.category] ?? 0 })),
      guild: { id: snapshot.guild.id, name: snapshot.guild.name },
      channels: snapshot.channels.filter((channel) => channel.selectable),
      categories: snapshot.categories,
      botPermissions: snapshot.botPermissions,
      missingGuildPermissions: snapshot.missingGuildPermissions,
      fetchedAt: snapshot.fetchedAt,
    });
  });
}

const routeSchema = z.object({
  channelId: z.union([z.string().regex(SNOWFLAKE), z.null()]),
  enabled: z.boolean(),
});

/** `PUT /api/notifications/routes/[category]` — `{ channelId, enabled }`. */
export function handleSaveRoute(request: Request, deps: RouteDeps, category: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.notifications, limitKey(request, deps, guarded.session.discordId));
    const id = requireCategory(category);
    const definition = getNotificationCategory(id);
    const body = await readJson(request, routeSchema);
    const { dispatcher, channelDirectory } = deps.services;
    // A channel ID from the browser is never trusted: it must be a channel
    // of the configured guild that the bot can post in, and a sensitive
    // category may not be routed to a channel every member can read.
    let channelId: string | null = null;
    if (body.channelId !== null) {
      const channel = await channelDirectory.validateDestination(body.channelId, {
        sensitive: definition?.sensitive ?? false,
      });
      channelId = channel.id;
    }
    const route = await dispatcher.set(id, { channelId, enabled: body.enabled }, guarded.session.discordId, {
      ipAddress: clientIp(request, deps),
    });
    return json({ route });
  });
}

/** `DELETE /api/notifications/routes/[category]` — back to the default behaviour. */
export function handleResetRoute(request: Request, deps: RouteDeps, category: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.notifications, limitKey(request, deps, guarded.session.discordId));
    const id = requireCategory(category);
    const removed = await deps.services.dispatcher.reset(id, guarded.session.discordId, {
      ipAddress: clientIp(request, deps),
    });
    const route: RouteState = await deps.services.dispatcher.get(id);
    return json({ route, removed });
  });
}

/** `POST /api/notifications/routes/[category]/test` — sends one labelled test notification. */
export function handleTestRoute(request: Request, deps: RouteDeps, category: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.notificationTest, limitKey(request, deps, guarded.session.discordId));
    const id = requireCategory(category);
    const result = await deps.services.dispatcher.sendTest(id, guarded.session.discordId, {
      ipAddress: clientIp(request, deps),
    });
    return json({
      deliveryId: result.id,
      channelId: result.channelId,
      delivered: result.delivered,
      message: result.delivered
        ? "The test notification was sent."
        : "The test notification was recorded and is waiting for a retry.",
    });
  });
}

const DELIVERY_STATUSES = ["pending", "sent", "failed", "skipped"] as const;

/** `GET /api/notifications/history?category=&status=&from=&to=&page=&pageSize=` */
export function handleListHistory(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const category = queryString(url, "category", 100);
    if (category !== undefined && !isNotificationCategory(category)) {
      throw new AppError("VALIDATION", `Unknown notification category "${category}"`, { expose: true });
    }
    const status = queryString(url, "status", 20);
    if (status !== undefined && !(DELIVERY_STATUSES as readonly string[]).includes(status)) {
      throw new AppError("VALIDATION", "Unknown status filter", { expose: true });
    }
    const from = queryString(url, "from", 40);
    const to = queryString(url, "to", 40);
    const parseDate = (value: string | undefined, name: string): Date | undefined => {
      if (value === undefined) return undefined;
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) {
        throw new AppError("VALIDATION", `${name} must be a date`, { expose: true });
      }
      return date;
    };
    const filters = {
      category,
      status: status as (typeof DELIVERY_STATUSES)[number] | undefined,
      from: parseDate(from, "from"),
      to: parseDate(to, "to"),
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    };
    const { notifications } = deps.services;
    const [history, summary] = await Promise.all([
      notifications.history(filters),
      notifications.summary(new Date(Date.now() - 7 * 86_400_000)),
    ]);
    // The message payload is never returned: it can contain member content.
    return json({
      items: history.items.map(deliverySummary),
      total: history.total,
      page: filters.page,
      pageSize: filters.pageSize,
      summary7d: summary,
    });
  });
}

/** `POST /api/notifications/history/[id]/retry` — manual retry of one delivery. */
export function handleRetryDelivery(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "channels.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.retry, limitKey(request, deps, guarded.session.discordId));
    const deliveryId = parseUuid(id);
    const result = await deps.services.notifications.retry(deliveryId);
    return json({
      id: result.id,
      delivered: result.delivered,
      message: result.delivered
        ? "The notification was delivered."
        : "The retry did not succeed yet; it stays in the queue.",
    });
  });
}
