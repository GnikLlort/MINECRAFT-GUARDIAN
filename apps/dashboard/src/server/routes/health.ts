import type { HealthCheck } from "@guardian/shared";
import { json, type RouteDeps } from "../http.js";

/**
 * Readiness probe used by the container health check. It needs no session.
 *
 * The response never carries connection details: the reason for a failure is
 * written to the log so that a public probe cannot be used to learn about the
 * deployment.
 */
export async function handleHealth(deps: RouteDeps): Promise<Response> {
  const { database, logger } = deps.services;
  let check: HealthCheck;
  try {
    check = { status: "ok", latencyMs: await database.ping() };
  } catch (error) {
    logger.error({ err: error }, "health check failed");
    check = { status: "fail" };
  }
  const ready = check.status === "ok";
  return json(
    { status: ready ? "ok" : "fail", service: "dashboard", checks: { database: check } },
    { status: ready ? 200 : 503 },
  );
}
