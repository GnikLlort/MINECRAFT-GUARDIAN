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
    deps = { services: await getServices() };
  } catch (error) {
    console.error("[guardian-dashboard] services are unavailable", error);
    return json(
      { error: { code: "CONFIGURATION", message: "The dashboard is not configured correctly" } },
      { status: 500 },
    );
  }
  try {
    return await run(deps);
  } catch (error) {
    // Handlers translate their own errors; anything that escapes is a bug.
    deps.services.logger.error({ err: error }, "unhandled route error");
    return json({ error: { code: "INTERNAL", message: "An unexpected error occurred" } }, { status: 500 });
  }
}
