import { guard, isResponse, json } from "@/server/http";
import { withServices } from "@/server/route";

/** POST /api/onboarding/complete — records that the wizard finished. */
export async function POST(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { mutation: true, ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    if (!guarded.tenant) return json({ error: { code: "TENANT_REQUIRED" } }, { status: 409 });
    const tenant = await deps.services.install.completeOnboarding(
      guarded.tenant.id,
      guarded.user.discordId,
    );
    return json({
      ok: true,
      tenant: tenant ? { id: tenant.id, onboardingCompletedAt: tenant.onboardingCompletedAt } : null,
    });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
