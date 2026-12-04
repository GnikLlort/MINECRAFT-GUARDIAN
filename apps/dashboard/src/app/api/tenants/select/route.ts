import { TENANT_COOKIE_NAME } from "@guardian/config";
import { guard, isResponse, redirect, serializeCookie } from "@/server/http";
import { withServices } from "@/server/route";

/**
 * POST /api/tenants/select
 *
 * Switches the active Discord server. The cookie only remembers a choice: it
 * is re-validated against the account's memberships on every request, so
 * editing it cannot grant access to another server.
 */
export async function POST(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { mutation: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    const form = await request.formData();
    const token = form.get("csrf");
    if (typeof token !== "string" || token !== guarded.session.csrfToken) {
      return new Response(null, { status: 403, headers: { location: "/servers?error=csrf" } });
    }
    const tenantId = form.get("tenant");
    if (typeof tenantId !== "string" || !guarded.tenants.some((entry) => entry.tenant.id === tenantId)) {
      return new Response(null, { status: 403, headers: { location: "/servers?error=forbidden" } });
    }
    const next = form.get("next");
    const location = typeof next === "string" && next.startsWith("/") && !next.startsWith("//") ? next : "/";
    return redirect(location, {
      "set-cookie": serializeCookie(TENANT_COOKIE_NAME, tenantId, {
        maxAgeSeconds: 365 * 24 * 3600,
        sameSite: "Lax",
        secure: deps.services.config.isProduction,
      }),
    });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
