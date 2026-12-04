import { z } from "zod";
import {
  createAutomodRule,
  deleteAutomodRule,
  listAutomodRules,
  updateAutomodRule,
} from "@guardian/database";
import type { Permission } from "@guardian/permissions";
import { AppError, NotFoundError } from "@guardian/shared";
import {
  activeGuildId,
  clientIp,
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

const ACTION_PERMISSIONS = {
  warn: "moderation.warn",
  timeout: "moderation.timeout",
  kick: "moderation.kick",
  ban: "moderation.ban",
  unban: "moderation.ban",
  untimeout: "moderation.timeout",
} as const satisfies Record<string, Permission>;

type ActionName = keyof typeof ACTION_PERMISSIONS;

const actionSchema = z.object({
  action: z.enum(["warn", "timeout", "kick", "ban", "unban", "untimeout"]),
  targetId: z.string().regex(/^\d{17,20}$/, "must be a Discord snowflake"),
  reason: z.string().trim().min(3).max(500),
  durationSeconds: z
    .number()
    .int()
    .min(1)
    .max(28 * 24 * 3_600)
    .optional(),
  severity: z.enum(["minor", "moderate", "severe"]).optional(),
  points: z.number().int().min(0).max(100).optional(),
  deleteMessageSeconds: z.number().int().min(0).max(604_800).optional(),
});

/**
 * `POST /api/moderation/actions` — a punishment issued from the dashboard.
 * The permission depends on the action and is checked before anything else.
 */
export function handleModerationAction(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    // The body is read first only to learn which permission the action needs.
    const body = await readJson(request, actionSchema);
    const guarded = await guard(request, deps, {
      permission: ACTION_PERMISSIONS[body.action as ActionName],
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const actorId = guarded.session.discordId;
    const { moderation } = deps.services;
    const base = {
      targetId: body.targetId,
      moderatorId: actorId,
      reason: body.reason,
      ipAddress: clientIp(request, deps),
    };
    switch (body.action) {
      case "warn": {
        const result = await moderation.warn({ ...base, severity: body.severity, points: body.points });
        return json({
          case: result.moderationCase,
          warning: result.warning,
          activePoints: result.activePoints,
        });
      }
      case "timeout":
        if (body.durationSeconds === undefined) {
          throw new AppError("VALIDATION", "durationSeconds is required for a timeout", { expose: true });
        }
        return json({ case: await moderation.timeout({ ...base, durationSeconds: body.durationSeconds }) });
      case "untimeout":
        return json({ case: await moderation.untimeout(base) });
      case "kick":
        return json({ case: await moderation.kick(base) });
      case "ban":
        return json({
          case: await moderation.ban({ ...base, deleteMessageSeconds: body.deleteMessageSeconds }),
        });
      case "unban":
        return json({ case: await moderation.unban(base) });
    }
  });
}

/** `GET /api/moderation/cases?target=&action=&source=&page=` */
export function handleListCases(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.view" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const action = queryString(url, "action");
    const source = queryString(url, "source");
    const result = await deps.services.moderation.listCases({
      targetDiscordId: queryString(url, "target"),
      action:
        action === undefined
          ? undefined
          : (action as Parameters<typeof deps.services.moderation.listCases>[0]["action"]),
      source:
        source === undefined
          ? undefined
          : (source as Parameters<typeof deps.services.moderation.listCases>[0]["source"]),
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}

/** `GET /api/moderation/cases/[id]` */
export function handleGetCase(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.view" });
    if (isResponse(guarded)) return guarded;
    const caseId = parseUuid(id);
    return json(await deps.services.moderation.getCase(caseId));
  });
}

const reasonSchema = z.object({ reason: z.string().trim().min(3).max(500) });

/** `PATCH /api/moderation/cases/[id]` — `{ reason }` */
export function handleEditCase(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.manage_cases", mutation: true });
    if (isResponse(guarded)) return guarded;
    const caseId = parseUuid(id);
    const body = await readJson(request, reasonSchema);
    const updated = await deps.services.moderation.editCaseReason({
      caseId,
      actorId: guarded.session.discordId,
      reason: body.reason,
      ipAddress: clientIp(request, deps),
    });
    return json({ case: updated });
  });
}

/** `DELETE /api/moderation/cases/[id]` — `{ reason }` */
export function handleDeleteCase(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.manage_cases", mutation: true });
    if (isResponse(guarded)) return guarded;
    const caseId = parseUuid(id);
    const body = await readJson(request, reasonSchema);
    await deps.services.moderation.deleteCase({
      caseId,
      actorId: guarded.session.discordId,
      reason: body.reason,
      ipAddress: clientIp(request, deps),
    });
    return json({ deleted: true });
  });
}

/** `GET /api/moderation/warnings?target=` */
export function handleListWarnings(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.view" });
    if (isResponse(guarded)) return guarded;
    const target = queryString(new URL(request.url), "target");
    if (!target || !/^\d{17,20}$/.test(target)) {
      throw new AppError("VALIDATION", "target must be a Discord snowflake", { expose: true });
    }
    return json({ items: await deps.services.moderation.listWarnings(target) });
  });
}

const removeWarningSchema = z.object({
  warningId: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});

/** `POST /api/moderation/warnings` — removes an active warning. */
export function handleRemoveWarning(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.manage_cases", mutation: true });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, removeWarningSchema);
    const warning = await deps.services.moderation.removeWarning({
      warningId: body.warningId,
      actorId: guarded.session.discordId,
      reason: body.reason,
      ipAddress: clientIp(request, deps),
    });
    return json({ warning });
  });
}

/** `GET /api/moderation/appeals?status=&page=` */
export function handleListAppeals(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.manage_appeals" });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const status = queryString(url, "status");
    const result = await deps.services.moderation.listAppeals({
      status: status === "pending" || status === "approved" || status === "denied" ? status : undefined,
      page: queryInt(url, "page", 1, 1, 1000),
      pageSize: queryInt(url, "pageSize", 25, 1, 100),
    });
    return json(result);
  });
}

const reviewAppealSchema = z.object({
  decision: z.enum(["approved", "denied"]),
  notes: z.string().trim().min(3).max(500),
});

/** `POST /api/moderation/appeals/[id]` — `{ decision, notes }` */
export function handleReviewAppeal(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.manage_appeals", mutation: true });
    if (isResponse(guarded)) return guarded;
    const appealId = parseUuid(id);
    const body = await readJson(request, reviewAppealSchema);
    const moderationCase = await deps.services.moderation.reviewAppeal({
      appealId,
      reviewerId: guarded.session.discordId,
      decision: body.decision,
      notes: body.notes,
      ipAddress: clientIp(request, deps),
    });
    return json({ case: moderationCase });
  });
}

/** `GET /api/moderation/config` */
export function handleGetModerationConfig(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "moderation.view" });
    if (isResponse(guarded)) return guarded;
    return json({ config: await deps.services.moderation.getConfig() });
  });
}

const configSchema = z.object({ value: z.unknown() });

/** `PUT /api/moderation/config` — `{ value }` */
export function handleUpdateModerationConfig(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "moderation.manage_rules",
      feature: "moderation.automod",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, configSchema);
    return json({
      config: await deps.services.moderation.updateConfig(body.value, guarded.session.discordId),
    });
  });
}

const RULE_TYPES = [
  "spam",
  "flood",
  "repeated_message",
  "caps",
  "mention",
  "invite",
  "phishing",
  "suspicious_link",
  "banned_word",
  "scam_phrase",
  "attachment",
] as const;
const RULE_ACTIONS = ["log_only", "delete", "warn", "timeout", "kick"] as const;

const ruleSchema = z.object({
  name: z.string().trim().min(2).max(100),
  type: z.enum(RULE_TYPES),
  action: z.enum(RULE_ACTIONS),
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).default({}),
  timeoutSeconds: z.number().int().min(60).max(2_419_200).nullable().optional(),
});

/** `GET /api/moderation/rules` */
export function handleListRules(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "moderation.view",
      feature: "moderation.automod",
    });
    if (isResponse(guarded)) return guarded;
    return json({
      items: await listAutomodRules(deps.services.database.db, activeGuildId(guarded, deps.services)),
    });
  });
}

/** `POST /api/moderation/rules` */
export function handleCreateRule(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "moderation.manage_rules",
      feature: "moderation.automod",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const body = await readJson(request, ruleSchema);
    const rule = await createAutomodRule(deps.services.database.db, {
      guildId: activeGuildId(guarded, deps.services),
      ...body,
      timeoutSeconds: body.timeoutSeconds ?? null,
    });
    return json({ rule }, { status: 201 });
  });
}

const rulePatchSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  action: z.enum(RULE_ACTIONS).optional(),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  timeoutSeconds: z.number().int().min(60).max(2_419_200).nullable().optional(),
});

/** `PATCH /api/moderation/rules/[id]` */
export function handleUpdateRule(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "moderation.manage_rules",
      feature: "moderation.automod",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const ruleId = parseUuid(id);
    const body = await readJson(request, rulePatchSchema);
    const rule = await updateAutomodRule(deps.services.database.db, ruleId, body);
    if (!rule) throw new NotFoundError("Rule not found");
    return json({ rule });
  });
}

/** `DELETE /api/moderation/rules/[id]` */
export function handleDeleteRule(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, {
      permission: "moderation.manage_rules",
      feature: "moderation.automod",
      mutation: true,
    });
    if (isResponse(guarded)) return guarded;
    const ruleId = parseUuid(id);
    if (!(await deleteAutomodRule(deps.services.database.db, ruleId)))
      throw new NotFoundError("Rule not found");
    return json({ deleted: true });
  });
}
