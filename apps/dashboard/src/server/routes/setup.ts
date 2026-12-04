import { z } from "zod";
import { VISIBILITY_LABELS } from "@guardian/notifications";
import { AppError } from "@guardian/shared";
import { clientIp, guard, handle, isResponse, json, parseUuid, readJson, type RouteDeps } from "../http.js";
import { enforceRateLimit, mutationRateLimiters } from "../request.js";

const SNOWFLAKE = /^\d{17,20}$/;
const VISIBILITIES = Object.keys(VISIBILITY_LABELS) as [keyof typeof VISIBILITY_LABELS, ...(keyof typeof VISIBILITY_LABELS)[]];

function limitKey(request: Request, deps: RouteDeps, discordId: string): string {
  return `${discordId}:${clientIp(request, deps) ?? "local"}`;
}

/**
 * Every setup operation is owner-only. The guild, the roles and the channels
 * are always read from Discord on the server; the browser only sends IDs
 * that are checked against the live guild.
 */
const OWNER_ONLY = { ownerOnly: true, mutation: true } as const;

/** `GET /api/setup/plan` — what setup would do. Reads Discord only. */
export function handleSetupPlan(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.setup, limitKey(request, deps, guarded.session.discordId));
    const plan = await deps.services.serverSetup.plan();
    return json({ plan, visibilities: VISIBILITY_LABELS });
  });
}

const itemSchema = z.object({
  key: z.string().min(1).max(100),
  action: z.enum(["create", "reuse", "skip"]).optional(),
  existingChannelId: z.union([z.string().regex(SNOWFLAKE), z.null()]).optional(),
  visibility: z.enum(VISIBILITIES).optional(),
  applyPermissions: z.boolean().optional(),
  name: z.string().min(1).max(100).optional(),
});

const draftSchema = z.object({
  groups: z.array(z.string().min(1).max(40)).min(1).max(20),
  staffRoleIds: z.array(z.string().regex(SNOWFLAKE)).max(25),
  rolesToCreate: z.array(z.string().min(2).max(100)).max(5),
  items: z.array(itemSchema).max(100).optional(),
});

/** `POST /api/setup/operations` — stores the owner's choices as a draft. Nothing is created. */
export function handleCreateSetupDraft(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.setup, limitKey(request, deps, guarded.session.discordId));
    const body = await readJson(request, draftSchema);
    const operation = await deps.services.serverSetup.createDraft(body, guarded.session.discordId, clientIp(request, deps));
    return json({ operation }, { status: 201 });
  });
}

/** `GET /api/setup/operations/[id]` */
export function handleGetSetupOperation(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    const operation = await deps.services.serverSetup.get(parseUuid(id));
    return json({ operation });
  });
}

/** `POST /api/setup/operations/[id]/confirm` — records the explicit approval. */
export function handleConfirmSetup(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.setup, limitKey(request, deps, guarded.session.discordId));
    const operation = await deps.services.serverSetup.confirm(parseUuid(id), guarded.session.discordId, clientIp(request, deps));
    return json({ operation });
  });
}

/** `POST /api/setup/operations/[id]/apply` — creates and links what was confirmed. */
export function handleApplySetup(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.setupApply, limitKey(request, deps, guarded.session.discordId));
    const result = await deps.services.serverSetup.apply(parseUuid(id), guarded.session.discordId, clientIp(request, deps));
    return json(result);
  });
}

const createChannelSchema = z.object({
  kind: z.enum(["text", "category"]),
  name: z.string().min(1).max(100),
  parentId: z.union([z.string().regex(SNOWFLAKE), z.null()]).optional(),
  topic: z.string().max(1024).optional(),
  visibility: z.enum(VISIBILITIES),
  staffRoleIds: z.array(z.string().regex(SNOWFLAKE)).max(25),
  links: z.array(z.string().min(1).max(100)).max(60).optional(),
});

/** `POST /api/setup/channels` — creates one channel or category. */
export function handleCreateChannel(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.channels, limitKey(request, deps, guarded.session.discordId));
    const body = await readJson(request, createChannelSchema);
    const result = await deps.services.serverSetup.createChannel(body, guarded.session.discordId, clientIp(request, deps));
    return json(result, { status: 201 });
  });
}

const renameSchema = z.object({ name: z.string().min(1).max(100) });

/** `PATCH /api/setup/channels/[id]` — renames a channel. Only the name changes. */
export function handleRenameChannel(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.channels, limitKey(request, deps, guarded.session.discordId));
    if (!SNOWFLAKE.test(id)) throw new AppError("VALIDATION", "The channel ID is not valid", { expose: true });
    const body = await readJson(request, renameSchema);
    await deps.services.serverSetup.renameChannel(id, body.name, guarded.session.discordId, clientIp(request, deps));
    return json({ renamed: true });
  });
}

const visibilitySchema = z.object({
  visibility: z.enum(VISIBILITIES),
  staffRoleIds: z.array(z.string().regex(SNOWFLAKE)).max(25),
});

/** `PUT /api/setup/channels/[id]/visibility` — applies a visibility preset. */
export function handleSetChannelVisibility(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, OWNER_ONLY);
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(mutationRateLimiters.channels, limitKey(request, deps, guarded.session.discordId));
    if (!SNOWFLAKE.test(id)) throw new AppError("VALIDATION", "The channel ID is not valid", { expose: true });
    const body = await readJson(request, visibilitySchema);
    await deps.services.serverSetup.setVisibility(id, body.visibility, body.staffRoleIds, guarded.session.discordId, clientIp(request, deps));
    return json({ updated: true });
  });
}
