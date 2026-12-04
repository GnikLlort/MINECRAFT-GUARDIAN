import { and, count, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  getTenantById,
  listPlans,
  listAllAuditLogs,
  listTenantAuditLogs,
  listTenantMembers,
  listTenants,
  minecraftServers,
} from "@guardian/database";
import { ASSIGNABLE_TENANT_ROLES, FEATURE_KEYS, type TenantRole } from "@guardian/permissions";
import { AppError, NotFoundError } from "@guardian/shared";
import {
  clientIp,
  guard,
  handle,
  isResponse,
  json,
  queryInt,
  queryString,
  readJson,
  type RouteDeps,
} from "../http.js";

const SNOWFLAKE = /^\d{17,20}$/;

/* --------------------------- tenant memberships --------------------------- */

/** `GET /api/admin/tenant-members` — roles for the active tenant only. */
export function handleListTenantMembers(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { permission: "members.view" });
    if (isResponse(guarded)) return guarded;
    if (!guarded.tenant) return json({ items: [] });
    return json({
      items: await listTenantMembers(deps.services.database.db, guarded.tenant.id),
      assignableRoles: ASSIGNABLE_TENANT_ROLES,
    });
  });
}

const memberActionSchema = z.object({
  action: z.enum(["assign", "revoke"]),
  discordId: z.string().regex(SNOWFLAKE, "must be a Discord snowflake"),
  role: z.enum(["TENANT_ADMIN", "TENANT_MODERATOR", "TENANT_VIEWER"]).optional(),
  reason: z.string().trim().max(500).optional(),
});

/**
 * `POST /api/admin/tenant-members`
 *
 * Only the owner of this server may change roles. TENANT_OWNER is never
 * assignable here: guild ownership is the only path to it, and the platform
 * console is read-only.
 */
export function handleTenantMemberAction(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { mutation: true, ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    if (!guarded.tenant) throw new AppError("FORBIDDEN", "Select a server first", { expose: true });
    const body = await readJson(request, memberActionSchema);
    const actorId = guarded.session.discordId;
    const context = { ipAddress: clientIp(request, deps) };
    if (body.discordId === deps.services.config.ownerDiscordId) {
      throw new AppError("FORBIDDEN", "The platform owner account cannot be changed here", { expose: true });
    }

    if (body.action === "assign") {
      if (!body.role) throw new AppError("VALIDATION", "Choose a role", { expose: true });
      const member = await deps.services.authz.assignTenantMember(
        {
          tenantId: guarded.tenant.id,
          discordId: body.discordId,
          role: body.role as TenantRole,
          grantedBy: actorId,
          reason: body.reason ?? null,
          source: "manual",
        },
        context,
      );
      return json({ assigned: true, member });
    }

    const targetRole = body.role;
    const removed = await deps.services.authz.revokeTenantMember(
      {
        tenantId: guarded.tenant.id,
        discordId: body.discordId,
        revokedBy: actorId,
        reason: body.reason ?? null,
      },
      context,
    );
    if (!removed) throw new NotFoundError("That account has no live role in this server");
    const sessions = await deps.services.auth.revokeAllSessions(
      body.discordId,
      actorId,
      `tenant role revoked${targetRole ? `: ${targetRole}` : ""}`,
    );
    return json({ revoked: true, sessionsRevoked: sessions });
  });
}

/* ------------------------------- platform -------------------------------- */

async function tenantSummary(deps: RouteDeps, tenantId: string) {
  const db = deps.services.database.db;
  const [tenant, subscription, usage] = await Promise.all([
    getTenantById(db, tenantId),
    deps.services.entitlements.resolve(tenantId).catch(() => null),
    db
      .select({ value: count() })
      .from(minecraftServers)
      .where(and(eq(minecraftServers.tenantId, tenantId), isNull(minecraftServers.deletedAt))),
  ]);
  return {
    tenant,
    plan: subscription?.plan ?? null,
    entitlements: subscription?.entitlements ?? null,
    usage: { minecraftServers: usage[0]?.value ?? 0 },
  };
}

/** `GET /api/platform/tenants?status=&search=&page=` — platform owner only. */
export function handlePlatformTenants(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { platformOnly: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const page = queryInt(url, "page", 1, 1, 1_000);
    const status = queryString(url, "status");
    const search = queryString(url, "search");
    const { items, total } = await listTenants(deps.services.database.db, {
      status: status === "active" || status === "suspended" || status === "deleted" ? status : undefined,
      search: search ?? undefined,
      page,
      pageSize: 50,
    });
    const summaries = await Promise.all(items.map((tenant) => tenantSummary(deps, tenant.id)));
    return json({ items: summaries.filter((entry) => entry.tenant !== null), total, page });
  });
}

/** `GET /api/platform/tenants/[id]` — detail, audit trail and effective plan. */
export function handlePlatformTenant(request: Request, deps: RouteDeps, id: string): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { platformOnly: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    const summary = await tenantSummary(deps, id);
    if (!summary.tenant) throw new NotFoundError("Tenant not found");
    const audit = await listTenantAuditLogs(deps.services.database.db, id, { page: 1, pageSize: 25 });
    return json({ ...summary, audit, features: FEATURE_KEYS });
  });
}

/** `GET /api/platform/plans` — the plan catalog and its feature matrix (read-only). */
export function handlePlatformPlans(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { platformOnly: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    return json({
      plans: await listPlans(deps.services.database.db, { includeArchived: true }),
      features: FEATURE_KEYS,
    });
  });
}

/** `GET /api/platform/audit?page=` — platform-wide audit feed. */
export function handlePlatformAudit(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { platformOnly: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    const url = new URL(request.url);
    const page = queryInt(url, "page", 1, 1, 1_000);
    const audit = await listAllAuditLogs(deps.services.database.db, { page, pageSize: 50 });
    return json(audit);
  });
}

export { tenantSummary };
