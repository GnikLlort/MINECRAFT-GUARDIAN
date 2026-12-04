import { z } from "zod";

/**
 * Every queue the worker owns. Periodic queues use the `singleton` policy so
 * that two worker processes can never run the same maintenance pass at once.
 */
export const QUEUE = {
  minecraftDispatch: "minecraft.dispatch",
  minecraftCheck: "minecraft.check",
  moderationExpire: "moderation.expire",
  securityExpire: "security.expire",
  notificationsRetry: "notifications.retry",
  communityExpire: "community.expire",
  maintenancePrune: "maintenance.prune",
  backupCreate: "backup.create",
  backupPrune: "backup.prune",
} as const;

export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

const empty = z.object({}).strict();

export const PAYLOADS = {
  [QUEUE.minecraftDispatch]: empty,
  [QUEUE.minecraftCheck]: z.object({ serverId: z.uuid(), tenantId: z.uuid().optional(), guildId: z.string().optional() }).strict(),
  [QUEUE.moderationExpire]: empty,
  [QUEUE.securityExpire]: empty,
  [QUEUE.notificationsRetry]: empty,
  [QUEUE.communityExpire]: empty,
  [QUEUE.maintenancePrune]: empty,
  [QUEUE.backupCreate]: z.object({ triggeredBy: z.string().min(1).max(100).default("system:worker") }).strict(),
  [QUEUE.backupPrune]: empty,
} satisfies Record<QueueName, z.ZodType>;

export type BackupCreatePayload = z.infer<(typeof PAYLOADS)[typeof QUEUE.backupCreate]>;
export type MinecraftCheckPayload = z.infer<(typeof PAYLOADS)[typeof QUEUE.minecraftCheck]>;

export interface QueueDefinition {
  name: QueueName;
  description: string;
  policy: "standard" | "singleton";
  retryLimit: number;
  retryDelay: number;
  /** A job that runs longer than this is considered lost and retried. */
  expireInSeconds: number;
  /** How long finished jobs stay visible in the dashboard. */
  retentionSeconds: number;
  deleteAfterSeconds: number;
  localConcurrency: number;
}

const DAY = 24 * 3600;

export const QUEUE_DEFINITIONS: readonly QueueDefinition[] = [
  {
    name: QUEUE.minecraftDispatch,
    description: "Queues a check for every Minecraft server that is due",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 15,
    expireInSeconds: 120,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.minecraftCheck,
    description: "Pings one Minecraft server and records the result",
    policy: "standard",
    retryLimit: 2,
    retryDelay: 15,
    expireInSeconds: 120,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 5,
  },
  {
    name: QUEUE.moderationExpire,
    description: "Lifts expired timeouts and bans and expires old warnings",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 30,
    expireInSeconds: 300,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.securityExpire,
    description: "Releases expired quarantines and expires verification links",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 30,
    expireInSeconds: 300,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.notificationsRetry,
    description: "Retries notification deliveries that are still pending",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 15,
    expireInSeconds: 300,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.communityExpire,
    description: "Ends due giveaways and polls, removes expired roles, sends scheduled announcements",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 30,
    expireInSeconds: 300,
    retentionSeconds: DAY,
    deleteAfterSeconds: 7 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.maintenancePrune,
    description: "Deletes expired sessions, states and old operational data",
    policy: "singleton",
    retryLimit: 2,
    retryDelay: 300,
    expireInSeconds: 1800,
    retentionSeconds: 7 * DAY,
    deleteAfterSeconds: 30 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.backupCreate,
    description: "Writes, verifies and records an encrypted database backup",
    policy: "singleton",
    retryLimit: 1,
    retryDelay: 600,
    expireInSeconds: 3600,
    retentionSeconds: 30 * DAY,
    deleteAfterSeconds: 90 * DAY,
    localConcurrency: 1,
  },
  {
    name: QUEUE.backupPrune,
    description: "Deletes backups past the retention period",
    policy: "singleton",
    retryLimit: 1,
    retryDelay: 600,
    expireInSeconds: 600,
    retentionSeconds: 30 * DAY,
    deleteAfterSeconds: 90 * DAY,
    localConcurrency: 1,
  },
];

export interface ScheduleDefinition {
  queue: QueueName;
  /** Six-field cron expression (seconds first), evaluated in UTC. */
  cron: string;
}

/**
 * Cron expression that fires every `seconds` seconds. Values above a minute
 * that are not whole minutes fall back to once a minute; per-server windows
 * keep the effective check cadence correct either way.
 */
export function everySeconds(seconds: number): string {
  const value = Math.max(1, Math.floor(seconds));
  if (value <= 59) return `*/${value} * * * * *`;
  if (value % 60 === 0) return `0 */${value / 60} * * * *`;
  return "0 * * * * *";
}

/** The recurring jobs. Times are UTC; the daily jobs avoid the top of the hour. */
export function buildSchedules(dispatchSeconds: number): ScheduleDefinition[] {
  return [
    { queue: QUEUE.minecraftDispatch, cron: everySeconds(dispatchSeconds) },
    { queue: QUEUE.moderationExpire, cron: "*/30 * * * * *" },
    { queue: QUEUE.securityExpire, cron: "*/30 * * * * *" },
    { queue: QUEUE.notificationsRetry, cron: "*/30 * * * * *" },
    { queue: QUEUE.communityExpire, cron: "*/30 * * * * *" },
    { queue: QUEUE.maintenancePrune, cron: "17 3 * * *" },
    { queue: QUEUE.backupCreate, cron: "40 3 * * *" },
    { queue: QUEUE.backupPrune, cron: "5 4 * * *" },
  ];
}
