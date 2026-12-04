import { z } from "zod";
import {
  getEconomyLeaderboard,
  getLevelLeaderboard,
  listAchievements,
  listAnnouncements,
  listEvents,
  listGiveaways,
  listPolls,
  listShopItems,
  listSuggestions,
  listTickets,
  listTransactions,
  type TicketRow,
} from "@guardian/database";
import { AppError } from "@guardian/shared";
import {
  guard,
  handle,
  isResponse,
  json,
  queryInt,
  queryString,
  readJson,
  parseUuid,
  type RouteDeps,
} from "../http.js";

const SNOWFLAKE = /^\d{17,20}$/;

/* --------------------------------- tickets -------------------------------- */

/** `GET /api/community/tickets?status=&type=&page=` */
export function handleListTickets(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "tickets.view", feature: "tickets.support" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    const type = queryString(url, "type");
    return json(
      await listTickets(deps.services.database.db, {
        status:
          status === "open" || status === "claimed" || status === "closed" || status === "archived"
            ? status
            : undefined,
        type:
          type === "general" ||
          type === "technical" ||
          type === "player_report" ||
          type === "ban_appeal" ||
          type === "staff_application" ||
          type === "admin_support"
            ? type
            : undefined,
        page: queryInt(url, "page", 1, 1, 1000),
        pageSize: queryInt(url, "pageSize", 25, 1, 100),
      }),
    );
  });
}

/** `GET /api/community/tickets/[id]` — ticket and its transcript. */
export function handleGetTicket(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "tickets.view", feature: "tickets.support" });
    if (isResponse(guarded)) return guarded;
    return json(await deps.services.tickets.get(parseUuid(id)));
  });
}

const ticketActionSchema = z.object({
  action: z.enum(["claim", "close", "reopen", "archive"]),
  reason: z.string().trim().min(3).max(500).optional(),
});

/** `POST /api/community/tickets/[id]` — `{ action, reason? }` */
export function handleTicketAction(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "tickets.manage",
      feature: "tickets.support",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const ticketId = parseUuid(id);
    const body = await readJson(request, ticketActionSchema);
    const actorId = guarded.session.discordId;
    const { tickets } = deps.services;
    switch (body.action) {
      case "claim":
        return json({ ticket: await tickets.claim({ ticketId, staffId: actorId }) });
      case "close": {
        if (!body.reason)
          throw new AppError("VALIDATION", "A reason is required to close a ticket", { expose: true });
        return json({ ticket: await tickets.close({ ticketId, actorId, reason: body.reason }) });
      }
      case "reopen":
        return json({ ticket: await tickets.reopen({ ticketId, actorId }) });
      case "archive":
        await tickets.archive(ticketId, actorId);
        return json({ archived: true });
    }
  });
}

/* --------------------------------- economy -------------------------------- */

/** `GET /api/community/economy?target=` — balance, transactions, shop, leaderboard. */
export function handleEconomy(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "community.view" });
    if (isResponse(guarded)) return guarded;
    const db = deps.services.database.db;
    const target = queryString(new URL(request.url), "target");
    if (target !== undefined && !SNOWFLAKE.test(target)) {
      throw new AppError("VALIDATION", "target must be a Discord snowflake", { expose: true });
    }
    const [account, transactions, shop, leaderboard] = await Promise.all([
      target ? deps.services.economy.balance(target) : Promise.resolve(null),
      target ? listTransactions(db, { discordId: target, page: 1, pageSize: 25 }) : Promise.resolve(null),
      listShopItems(db),
      getEconomyLeaderboard(db, 10),
    ]);
    return json({ account, transactions: transactions?.items ?? [], shop, leaderboard });
  });
}

const adjustSchema = z.object({
  targetId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  amount: z
    .number()
    .int()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((value) => value !== 0, "amount must not be zero"),
  reason: z.string().trim().min(3).max(500),
});

/** `POST /api/community/economy` — grants or removes currency. */
export function handleEconomyAdjust(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "community.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, adjustSchema);
    const account = await deps.services.economy.adminAdjust({
      discordId: body.targetId,
      amount: body.amount,
      reason: body.reason,
      actorId: guarded.session.discordId,
      idempotencyKey: `dashboard:${guarded.session.discordId}:${body.targetId}:${crypto.randomUUID()}`,
    });
    return json({ account });
  });
}

const shopItemSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).optional(),
  price: z.number().int().min(1).max(1_000_000),
  type: z.enum(["role", "perk", "cosmetic"]),
  roleId: z.union([z.string().regex(SNOWFLAKE), z.null()]).optional(),
  stock: z.number().int().min(0).nullable().optional(),
});

/** `POST /api/community/economy/shop` */
export function handleCreateShopItem(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "community.manage", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, shopItemSchema);
    const item = await deps.services.economy.createShopItem(body, guarded.session.discordId);
    return json({ item }, { status: 201 });
  });
}

/* ------------------------------- engagement ------------------------------- */

/** `GET /api/community/engagement?status=&page=` — polls, events, suggestions, levels. */
export function handleEngagement(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "community.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const page = queryInt(url, "page", 1, 1, 1000);
    const pageSize = queryInt(url, "pageSize", 25, 1, 100);
    const db = deps.services.database.db;
    const [polls, events, suggestions, announcements, achievements, levels] = await Promise.all([
      listPolls(db, { page, pageSize }),
      listEvents(db, { page, pageSize }),
      listSuggestions(db, { page, pageSize }),
      listAnnouncements(db, { page, pageSize }),
      listAchievements(db),
      getLevelLeaderboard(db, 10),
    ]);
    return json({
      polls: polls.items,
      events: events.items,
      suggestions: suggestions.items,
      announcements: announcements.items,
      achievements,
      levels,
    });
  });
}

const pollSchema = z.object({
  channelId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  question: z.string().trim().min(3).max(200),
  options: z.array(z.string().trim().min(1).max(100)).min(2).max(10),
  multipleChoice: z.boolean().default(false),
  anonymous: z.boolean().default(true),
  endsAt: z.coerce.date().nullable().optional(),
});

/** `POST /api/community/polls` */
export function handleCreatePoll(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "community.manage",
      feature: "community.advanced",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, pollSchema);
    const poll = await deps.services.engagement.createPoll({
      channelId: body.channelId,
      question: body.question,
      options: body.options,
      multipleChoice: body.multipleChoice,
      anonymous: body.anonymous,
      endsAt: body.endsAt ?? null,
      createdBy: guarded.session.discordId,
    });
    return json({ poll }, { status: 201 });
  });
}

/** `POST /api/community/polls/[id]` — closes a poll and returns the results. */
export function handleClosePoll(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "community.manage",
      feature: "community.advanced",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    return json(await deps.services.engagement.closePoll(parseUuid(id)));
  });
}

/* -------------------------------- giveaways ------------------------------- */

/** `GET /api/community/giveaways?status=&page=` */
export function handleListGiveaways(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "community.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    return json(
      await listGiveaways(deps.services.database.db, {
        status: status === "active" || status === "ended" || status === "cancelled" ? status : undefined,
        page: queryInt(url, "page", 1, 1, 1000),
        pageSize: queryInt(url, "pageSize", 25, 1, 100),
      }),
    );
  });
}

const giveawaySchema = z.object({
  channelId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  title: z.string().trim().min(3).max(100),
  description: z.string().trim().max(1000).optional(),
  prize: z.string().trim().min(1).max(200),
  winnerCount: z.number().int().min(1).max(50).default(1),
  durationMinutes: z.number().int().min(1).max(43_200),
});

/** `POST /api/community/giveaways` */
export function handleCreateGiveaway(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "community.manage",
      feature: "community.advanced",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, giveawaySchema);
    const giveaway = await deps.services.giveaways.create({
      channelId: body.channelId,
      title: body.title,
      description: body.description,
      prize: body.prize,
      winnerCount: body.winnerCount,
      durationMinutes: body.durationMinutes,
      createdBy: guarded.session.discordId,
    });
    return json({ giveaway }, { status: 201 });
  });
}

const giveawayActionSchema = z.object({ action: z.enum(["end", "cancel"]) });

/** `POST /api/community/giveaways/[id]` — `{ action: "end" | "cancel" }` */
export function handleGiveawayAction(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "community.manage",
      feature: "community.advanced",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const giveawayId = parseUuid(id);
    const body = await readJson(request, giveawayActionSchema);
    const actorId = guarded.session.discordId;
    if (body.action === "end") return json(await deps.services.giveaways.end(giveawayId, actorId));
    return json({ giveaway: await deps.services.giveaways.cancel(giveawayId, actorId) });
  });
}

export type { TicketRow };
