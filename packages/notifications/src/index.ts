import { and, asc, eq, lt, sql } from "drizzle-orm";
import { notificationDeliveries, type Database, type DbExecutor } from "@guardian/database";
import {
  NotFoundError,
  type DiscordEmbed,
  type DiscordEmbedField,
  type DiscordGateway,
  type DiscordMessagePayload,
  type Logger,
} from "@guardian/shared";

export const EMBED_COLORS = {
  info: 0x38bdf8,
  success: 0x22c55e,
  warning: 0xf59e0b,
  danger: 0xef4444,
  critical: 0x991b1b,
  neutral: 0x64748b,
} as const;

export interface EmbedInput {
  title: string;
  description?: string;
  color?: number;
  url?: string;
  fields?: DiscordEmbedField[];
  timestamp?: Date;
  footer?: string;
  thumbnailUrl?: string;
}

/** Builds a Discord embed with a consistent shape. */
export function buildEmbed(input: EmbedInput): DiscordEmbed {
  const embed: DiscordEmbed = { title: input.title.slice(0, 256), color: input.color ?? EMBED_COLORS.info };
  if (input.description) embed.description = input.description.slice(0, 4096);
  if (input.url) embed.url = input.url;
  if (input.fields && input.fields.length > 0) {
    embed.fields = input.fields.slice(0, 25).map((field) => ({
      name: field.name.slice(0, 256),
      value: field.value.slice(0, 1024),
      inline: field.inline,
    }));
  }
  embed.timestamp = (input.timestamp ?? new Date()).toISOString();
  embed.footer = { text: (input.footer ?? "Minecraft Guardian").slice(0, 2048) };
  if (input.thumbnailUrl) embed.thumbnail = { url: input.thumbnailUrl };
  return embed;
}

export function userMention(discordId: string): string {
  return `<@${discordId}>`;
}

export function channelMention(channelId: string): string {
  return `<#${channelId}>`;
}

export interface NotificationRequest {
  /** Logical event type, for example "minecraft.offline". */
  kind: string;
  /**
   * Unique key for this logical notification. Sending the same key twice
   * results in exactly one delivery.
   */
  dedupeKey: string;
  channelId: string;
  payload: DiscordMessagePayload;
}

export interface NotificationResult {
  /** Delivery row ID, or null when the key had already been used. */
  id: string | null;
  deduplicated: boolean;
  delivered: boolean;
}

/**
 * Notification outbox.
 *
 * `send` reserves the de-duplication key (unique index) and attempts immediate
 * delivery. If delivery fails for a transient reason the row stays pending and
 * the worker's `notifications` queue retries it.
 */
export class NotificationService {
  constructor(
    private readonly db: Database,
    private readonly discord: DiscordGateway,
    private readonly logger: Logger,
    private readonly maxAttempts = 5,
  ) {}

  async send(request: NotificationRequest): Promise<NotificationResult> {
    const rows = await this.db
      .insert(notificationDeliveries)
      .values({
        dedupeKey: request.dedupeKey,
        kind: request.kind,
        channelId: request.channelId,
        payload: request.payload as unknown as Record<string, unknown>,
      })
      .onConflictDoNothing()
      .returning({ id: notificationDeliveries.id });
    const row = rows[0];
    if (!row) {
      this.logger.debug({ dedupeKey: request.dedupeKey, kind: request.kind }, "notification deduplicated");
      return { id: null, deduplicated: true, delivered: false };
    }
    const delivered = await this.deliver(row.id);
    return { id: row.id, deduplicated: false, delivered };
  }

  /** Attempts delivery of one row. Returns true when the message was sent. */
  async deliver(deliveryId: string): Promise<boolean> {
    const row = await this.db.query.notificationDeliveries.findFirst({
      where: eq(notificationDeliveries.id, deliveryId),
    });
    if (!row || row.status === "sent" || row.status === "skipped") return true;
    // "failed" is terminal: the channel is gone or the attempts are exhausted.
    if (row.status === "failed" || row.attempts >= this.maxAttempts) return false;

    const attempts = row.attempts + 1;
    try {
      const messageId = await this.discord.sendChannelMessage(
        row.channelId,
        row.payload as unknown as DiscordMessagePayload,
      );
      await this.db
        .update(notificationDeliveries)
        .set({ status: "sent", messageId, sentAt: new Date(), attempts, errorMessage: null })
        .where(eq(notificationDeliveries.id, row.id));
      return true;
    } catch (error) {
      // A deleted channel will never recover; stop retrying immediately.
      const permanent = error instanceof NotFoundError || attempts >= this.maxAttempts;
      await this.db
        .update(notificationDeliveries)
        .set({
          status: permanent ? "failed" : "pending",
          attempts,
          errorMessage: error instanceof Error ? error.message.slice(0, 500) : "Unknown error",
        })
        .where(eq(notificationDeliveries.id, row.id));
      this.logger.warn({ err: error, deliveryId: row.id, attempts, permanent }, "notification delivery failed");
      return false;
    }
  }

  /** Retries pending deliveries. Returns the number of rows attempted. */
  async deliverPending(limit = 50): Promise<number> {
    const rows = await this.db
      .select({ id: notificationDeliveries.id })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.status, "pending"),
          lt(notificationDeliveries.attempts, this.maxAttempts),
          // Give the immediate attempt a moment before retrying.
          lt(notificationDeliveries.createdAt, new Date(Date.now() - 10_000)),
        ),
      )
      .orderBy(asc(notificationDeliveries.createdAt))
      .limit(limit);
    let attempted = 0;
    for (const row of rows) {
      await this.deliver(row.id);
      attempted += 1;
    }
    return attempted;
  }
}

/** Marks old sent/failed deliveries for cleanup. */
export async function pruneNotificationDeliveries(db: DbExecutor, cutoff: Date): Promise<number> {
  const rows = await db
    .delete(notificationDeliveries)
    .where(and(sql`${notificationDeliveries.status} <> 'pending'`, lt(notificationDeliveries.createdAt, cutoff)))
    .returning({ id: notificationDeliveries.id });
  return rows.length;
}
