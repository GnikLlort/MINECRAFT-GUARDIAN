import { scheduledJobs, systemHealth, type Database } from "@guardian/database";
import type { HealthCheck } from "@guardian/shared";
import { eq } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { createJobRunner, type JobDependencies } from "./jobs.js";
import { QUEUE_DEFINITIONS, buildSchedules, type ScheduleDefinition } from "./queues.js";

export interface WorkerOptions extends JobDependencies {
  connectionString: string;
  pgBossSchema: string;
  /** How often due Minecraft servers are queued, in seconds. */
  dispatchSeconds: number;
  /** Overrides for tests. */
  pollingIntervalSeconds?: number;
  retryLimit?: number;
  registerSchedules?: boolean;
}

export interface WorkerHandle {
  boss: PgBoss;
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): Promise<Record<string, HealthCheck>>;
}

/** Mirrors the pg-boss schedules into `scheduled_jobs` for the dashboard. */
export async function syncScheduledJobs(db: Database, schedules: ScheduleDefinition[]): Promise<void> {
  for (const schedule of schedules) {
    await db
      .insert(scheduledJobs)
      .values({ queue: schedule.queue, jobKey: schedule.queue, cron: schedule.cron, enabled: true })
      .onConflictDoUpdate({
        target: scheduledJobs.jobKey,
        set: { queue: schedule.queue, cron: schedule.cron, enabled: true, updatedAt: new Date() },
      });
  }
}

async function recordJobRun(db: Database, queue: string, status: "completed" | "failed"): Promise<void> {
  await db
    .update(scheduledJobs)
    .set({ lastRunAt: new Date(), lastStatus: status, updatedAt: new Date() })
    .where(eq(scheduledJobs.jobKey, queue));
}

/** Publishes the worker's own liveness for the dashboard and the bot. */
export async function publishHealth(
  db: Database,
  status: "healthy" | "degraded" | "down",
  metrics: Record<string, unknown> = {},
): Promise<void> {
  await db
    .insert(systemHealth)
    .values({ component: "worker", status, metrics, lastHeartbeatAt: new Date() })
    .onConflictDoUpdate({
      target: systemHealth.component,
      set: { status, metrics, lastHeartbeatAt: new Date(), updatedAt: new Date() },
    });
}

/**
 * The background worker: one pg-boss instance, one handler per queue and the
 * recurring schedules. Jobs are idempotent, so a retry after a crash or a
 * duplicate run never changes the outcome.
 */
export function createWorker(options: WorkerOptions): WorkerHandle {
  const { logger } = options;
  const boss = new PgBoss({
    connectionString: options.connectionString,
    schema: options.pgBossSchema,
    application_name: "guardian-worker",
    max: 4,
    ...(options.pollingIntervalSeconds ? { pollingIntervalSeconds: options.pollingIntervalSeconds } : {}),
  });
  boss.on("error", (error) => logger.error({ err: error }, "pg-boss error"));
  boss.on("warning", (warning) => logger.warn({ warning }, "pg-boss warning"));

  const run = createJobRunner(options);
  const schedules = buildSchedules(options.dispatchSeconds);
  let started = false;
  let heartbeat: NodeJS.Timeout | undefined;

  return {
    boss,

    async start() {
      if (started) return;
      await boss.start();
      started = true;

      for (const definition of QUEUE_DEFINITIONS) {
        await boss.createQueue(definition.name, {
          policy: definition.policy,
          retryLimit: options.retryLimit ?? definition.retryLimit,
          retryDelay: definition.retryDelay,
          expireInSeconds: definition.expireInSeconds,
          retentionSeconds: definition.retentionSeconds,
          deleteAfterSeconds: definition.deleteAfterSeconds,
        });
        await boss.work<Record<string, unknown>>(
          definition.name,
          { batchSize: 1, localConcurrency: definition.localConcurrency },
          async (jobs) => {
            for (const job of jobs) {
              const startedAt = Date.now();
              try {
                const result = await run(definition.name, job.data);
                await recordJobRun(options.db, definition.name, "completed").catch((error: unknown) =>
                  logger.warn({ err: error, queue: definition.name }, "could not record the job run"),
                );
                logger.info(
                  { queue: definition.name, jobId: job.id, durationMs: Date.now() - startedAt, result },
                  "job completed",
                );
              } catch (error) {
                await recordJobRun(options.db, definition.name, "failed").catch(() => undefined);
                logger.error({ err: error, queue: definition.name, jobId: job.id }, "job failed");
                throw error;
              }
            }
          },
        );
      }

      if (options.registerSchedules !== false) {
        for (const schedule of schedules) {
          await boss.schedule(schedule.queue, schedule.cron, {}, { tz: "UTC" });
        }
      }
      await syncScheduledJobs(options.db, schedules);
      await publishHealth(options.db, "healthy", { queues: QUEUE_DEFINITIONS.length, schedules: schedules.length });
      heartbeat = setInterval(() => {
        void publishHealth(options.db, "healthy").catch((error: unknown) =>
          logger.warn({ err: error }, "health heartbeat failed"),
        );
      }, 30_000);
      heartbeat.unref();
      logger.info({ queues: QUEUE_DEFINITIONS.length, schedules: schedules.length }, "worker started");
    },

    async stop() {
      if (!started) return;
      started = false;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      await boss.stop({ graceful: true, timeout: 30_000 });
      await publishHealth(options.db, "down").catch(() => undefined);
      logger.info("worker stopped");
    },

    async health() {
      const checks: Record<string, HealthCheck> = {};
      const startedAt = performance.now();
      try {
        await options.pool.query("SELECT 1");
        checks.database = { status: "ok", latencyMs: Math.round(performance.now() - startedAt) };
      } catch (error) {
        checks.database = { status: "fail", message: error instanceof Error ? error.message : String(error) };
      }
      try {
        const installed = await boss.isInstalled();
        checks.queue = installed ? { status: "ok" } : { status: "fail", message: "pg-boss schema is missing" };
      } catch (error) {
        checks.queue = { status: "fail", message: error instanceof Error ? error.message : String(error) };
      }
      checks.worker = started ? { status: "ok" } : { status: "fail", message: "not started" };
      return checks;
    },
  };
}
