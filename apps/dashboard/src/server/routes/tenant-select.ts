import { TENANT_COOKIE_NAME } from "@guardian/config";
import { sanitizeRedirectPath } from "../auth.js";
import { guard, handle, isResponse, redirect, serializeCookie, type RouteDeps } from "../http.js";
import { assertSameOriginForm } from "../request.js";

/** Server switcher uses a normal HTML form, not the mutation header API. */
export function handleTenantSelect(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const session = await guard(request, deps, { tenantOptional: true });
    if (isResponse(session)) return session;
    assertSameOriginForm(request, deps.services.config.appUrl);
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return new Response(null, { status: 400 });
    }
    const token = form.get("csrf");
    deps.services.auth.verifyCsrf(session, typeof token === "string" ? token : null);
    const tenantId = form.get("tenant");
    if (typeof tenantId !== "string" || !session.tenants.some((entry) => entry.tenant.id === tenantId)) {
      return new Response(null, { status: 403 });
    }
    const next = form.get("next");
    return redirect(sanitizeRedirectPath(typeof next === "string" ? next : null), {
      "set-cookie": serializeCookie(TENANT_COOKIE_NAME, tenantId, {
        maxAgeSeconds: 365 * 24 * 3600,
        sameSite: "Lax",
        secure: deps.services.config.isProduction,
      }),
    });
  });
}
