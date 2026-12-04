import { AppError } from "@guardian/shared";
import { guard, handle, isResponse, json, queryInt, queryString, type RouteDeps } from "../http.js";

const SECTIONS = ["overview", "moderation", "security", "community", "minecraft", "operations"] as const;
type Section = (typeof SECTIONS)[number];

/**
 * `GET /api/analytics/[section]?days=&from=&to=`
 *
 * Every section is read-only and cached inside `AnalyticsService` for a short
 * time, so several staff members loading the same page share one query set.
 */
export function handleAnalytics(request: Request, deps: RouteDeps, section: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "analytics.view" });
    if (isResponse(guarded)) return guarded;
    if (!(SECTIONS as readonly string[]).includes(section)) {
      throw new AppError("NOT_FOUND", `Unknown analytics section "${section}"`, { expose: true });
    }
    const url = new URL(request.url);
    const from = queryString(url, "from");
    const to = queryString(url, "to");
    const range = { days: queryInt(url, "days", 30, 1, 366), from, to };
    const { analytics } = deps.services;
    switch (section as Section) {
      case "overview":
        return json(await analytics.overview(range));
      case "moderation":
        return json(await analytics.moderation(range));
      case "security":
        return json(await analytics.security(range));
      case "community":
        return json(await analytics.community(range));
      case "minecraft":
        return json(await analytics.minecraft(range));
      case "operations":
        return json(await analytics.operations(range));
    }
  });
}

/** `GET /api/analytics/activity?granularity=day&days=` — zero-filled series. */
export function handleActivity(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "analytics.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const granularity = queryString(url, "granularity") ?? "day";
    if (granularity !== "hour" && granularity !== "day" && granularity !== "week") {
      throw new AppError("VALIDATION", "granularity must be hour, day or week", { expose: true });
    }
    return json(
      await deps.services.analytics.activity(
        {
          days: queryInt(url, "days", 30, 1, 366),
          from: queryString(url, "from"),
          to: queryString(url, "to"),
        },
        granularity,
      ),
    );
  });
}
