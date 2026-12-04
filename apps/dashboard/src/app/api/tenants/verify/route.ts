import { guard, isResponse, json } from "@/server/http";
import { withServices } from "@/server/route";

/** POST /api/tenants/verify — re-reads the bot's presence and permissions. */
export async function POST(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { mutation: true, ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    if (!guarded.tenant) return json({ error: { code: "TENANT_REQUIRED" } }, { status: 409 });
    const result = await deps.services.install.refreshTenant(guarded.tenant);
    return json({
      ok: true,
      installed: result.installed,
      missingPermissions: result.missingPermissions,
      tenant: result.tenant
        ? {
            id: result.tenant.id,
            name: result.tenant.name,
            botInstalled: result.tenant.botInstalled,
            status: result.tenant.status,
            onboardingCompletedAt: result.tenant.onboardingCompletedAt,
          }
        : null,
    });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
