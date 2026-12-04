import { createServer, type Server } from "node:http";
import type { Logger } from "./logger.js";

export type HealthStatus = "ok" | "degraded" | "fail";

export interface HealthCheck {
  status: HealthStatus;
  message?: string;
  latencyMs?: number;
}

export interface HealthReport {
  status: HealthStatus;
  service: string;
  uptimeSeconds: number;
  checks: Record<string, HealthCheck>;
}

export interface HealthServerOptions {
  service: string;
  port: number;
  host?: string;
  logger: Logger;
  /** Cheap liveness probe: is the process still doing its job? */
  liveness: () => boolean | Promise<boolean>;
  /** Readiness probe: are dependencies usable? */
  readiness: () => Promise<Record<string, HealthCheck>>;
}

export function summariseChecks(checks: Record<string, HealthCheck>): HealthStatus {
  const values = Object.values(checks);
  if (values.some((c) => c.status === "fail")) return "fail";
  if (values.some((c) => c.status === "degraded")) return "degraded";
  return "ok";
}

/**
 * Minimal HTTP health server used by the bot and the worker for container
 * health checks. `/healthz` is liveness, `/readyz` is readiness.
 */
export function createHealthServer(options: HealthServerOptions): { start(): Promise<void>; stop(): Promise<void> } {
  let server: Server | undefined;
  const startedAt = Date.now();

  const handler = async (url: string | undefined): Promise<{ status: number; body: unknown }> => {
    if (url === "/healthz") {
      const alive = await options.liveness();
      return { status: alive ? 200 : 503, body: { status: alive ? "ok" : "fail", service: options.service } };
    }
    if (url === "/readyz") {
      const checks = await options.readiness();
      const status = summariseChecks(checks);
      const report: HealthReport = {
        status,
        service: options.service,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        checks,
      };
      return { status: status === "fail" ? 503 : 200, body: report };
    }
    return { status: 404, body: { error: "not_found" } };
  };

  return {
    start(): Promise<void> {
      return new Promise((resolve, reject) => {
        server = createServer((req, res) => {
          void handler(req.url)
            .then(({ status, body }) => {
              res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
              res.end(JSON.stringify(body));
            })
            .catch((error: unknown) => {
              options.logger.error({ err: error }, "health check failed");
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ status: "fail" }));
            });
        });
        server.once("error", reject);
        server.listen(options.port, options.host ?? "0.0.0.0", () => resolve());
      });
    },
    stop(): Promise<void> {
      return new Promise((resolve) => {
        if (!server) return resolve();
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
