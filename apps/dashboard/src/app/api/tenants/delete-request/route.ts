import { setTenantSetting, writeTenantAuditLog } from "@guardian/database";
import { guard, isResponse, json } from "@/server/http";
import { withServices } from "@/server/route";

/**
 * POST /api/tenants/delete-request — asks the platform owner to delete this
 * tenant. Nothing is deleted immediately; the platform console can export,
 * suspend and purge with an explicit confirmation.
 */
export async function POST(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { mutation: true, ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    const tenant = guarded.tenant;
    if (!tenant) return json({ error: { code: "TENANT_REQUIRED" } }, { status: 409 });
    const requestedAt = new Date();
    await setTenantSetting(deps.services.database.db, {
      tenantId: tenant.id,
      key: "privacy.deletion_requested_at",
      value: { requestedAt: requestedAt.toISOString(), requestedBy: guarded.user.discordId },
      updatedBy: guarded.user.discordId,
    });
    await writeTenantAuditLog(deps.services.database.db, {
      tenantId: tenant.id,
      actorId: guarded.user.discordId,
      actorType: "discord_user",
      action: "tenant.deletion_requested",
      targetType: "tenant",
      targetId: tenant.id,
      result: "success",
      metadata: { requestedAt: requestedAt.toISOString() },
    });
    return json({ ok: true, requestedAt: requestedAt.toISOString() });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
