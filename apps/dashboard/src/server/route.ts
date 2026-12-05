import { cookies } from "next/headers";
import { TENANT_COOKIE_NAME } from "@guardian/config";
import { SESSION_COOKIE_NAME } from "@guardian/config";
import { runWithTenant } from "@guardian/database";
import { json, type RouteDeps } from "./http.js";
import { getServices } from "./context.js";

/**
 * Entry point of every Route Handler.
 *
 * The services are created on the first request. A configuration error is
 * reported as JSON instead of an HTML error page, so a misconfigured
 * deployment fails in a way that is visible in logs and health checks.
 */
export async function withServices(run: (deps: RouteDeps) => Promise<Response>): Promise<Response> {
  let deps: RouteDeps;
  try {
    const services = await getServices();
    const store = await cookies();
    const authenticated = await services.auth.authenticate(store.get(SESSION_COOKIE_NAME)?.value);
    const session = authenticated
      ? await services.auth.resolveTenant(authenticated, store.get(TENANT_COOKIE_NAME)?.value ?? null)
      : null;
    deps = { services, session };
  } catch (error) {
    console.error("[guardian-dashboard] services are unavailable", error);
    return json(
      { error: { code: "CONFIGURATION", message: "The dashboard is not configured correctly" } },
      { status: 500 },
    );
  }
  const execute = async (): Promise<Response> => {
    try {
      return await run(deps);
    } catch (error) {
      // Handlers translate their own errors; anything that escapes is a bug.
      deps.services.logger.error({ err: error }, "unhandled route error");
      return json({ error: { code: "INTERNAL", message: "An unexpected error occurred" } }, { status: 500 });
    }
  };
  // Every repository call runs inside the selected tenant's scope. Requests
  // without a tenant (login, health, platform console) run outside one, where
  // tenant-owned queries fail closed.
  return deps.session?.tenant
    ? runWithTenant(
        {
          tenantId: deps.session.tenant.id,
          guildId: deps.session.tenant.guildId,
          actor: {
            id: deps.session.user.discordId,
            sessionId: deps.session.session.id,
            type: "discord",
            purpose: "user",
          },
        },
        execute,
      )
    : execute();
}
