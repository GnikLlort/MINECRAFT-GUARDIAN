import { randomInt } from "node:crypto";
import {
  currentGuildId,
  createGiveaway,
  enterGiveaway,
  getGiveaway,
  listDueGiveaways,
  listGiveawayEntries,
  listGiveaways,
  listGiveawaysEndingSoon,
  markGiveawayReminderSent,
  updateGiveaway,
  type Database,
  type GiveawayRow,
  type SettingsRepository,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import { ConflictError, NotFoundError, ValidationError, sanitizePlainText, type DiscordGateway, type Logger } from "@guardian/shared";
import { COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, type CommunityConfig } from "./config.js";

export interface GiveawayServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  logger: Logger;
  guildId: string;
  /** Resolves the destination of every giveaway notification. */
  dispatcher: NotificationDispatcher;
  now?: () => Date;
}

/** Weighted draw without replacement using the CSPRNG. */
export function drawWinners(entries: { discordId: string; weight: number }[], count: number): string[] {
  const pool = entries.map((entry) => ({ ...entry, weight: Math.max(1, Math.floor(entry.weight)) }));
  const winners: string[] = [];
  while (winners.length < count && pool.length > 0) {
    const total = pool.reduce((sum, entry) => sum + entry.weight, 0);
    let roll = randomInt(total);
    let index = 0;
    for (; index < pool.length; index += 1) {
      const entry = pool[index];
      if (!entry) break;
      roll -= entry.weight;
      if (roll < 0) break;
    }
    const [picked] = pool.splice(Math.min(index, pool.length - 1), 1);
    if (picked) winners.push(picked.discordId);
  }
  return winners;
}

export class GiveawayService {
  private readonly now: () => Date;

  constructor(private readonly options: GiveawayServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  getConfig(): Promise<CommunityConfig> {
    return this.options.settings.get(COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, CommunityConfigSchema.parse(undefined));
  }

  async create(input: {
    channelId: string;
    title: string;
    description?: string;
    prize: string;
    winnerCount: number;
    durationMinutes: number;
    createdBy: string;
    now?: Date;
  }): Promise<GiveawayRow> {
    const title = sanitizePlainText(input.title, 100);
    const prize = sanitizePlainText(input.prize, 200);
    if (title.length < 3) throw new ValidationError("Title must be at least 3 characters");
    if (prize.length < 1) throw new ValidationError("Prize is required");
    if (!Number.isInteger(input.winnerCount) || input.winnerCount < 1 || input.winnerCount > 50) {
      throw new ValidationError("Winner count must be between 1 and 50");
    }
    if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 1 || input.durationMinutes > 43_200) {
      throw new ValidationError("Duration must be between 1 minute and 30 days");
    }
    const startsAt = input.now ?? new Date();
    const endsAt = new Date(startsAt.getTime() + input.durationMinutes * 60_000);
    const giveaway = await createGiveaway(this.options.db, {
      guildId: currentGuildId() ?? this.options.guildId,
      channelId: input.channelId,
      title,
      description: input.description ? sanitizePlainText(input.description, 1000) : null,
      prize,
      winnerCount: input.winnerCount,
      startsAt,
      endsAt,
      createdBy: input.createdBy,
    });
    await this.options.dispatcher.dispatch({
      category: "community.giveaway",
      dedupeKey: `giveaway:${giveaway.id}`,
      subject: title,
      fallbackChannelId: input.channelId,
      payload: {
        content: `🎉 **${title}**\nPrize: ${prize}\nEnds <t:${Math.floor(endsAt.getTime() / 1000)}:R>`,
      },
    });
    return giveaway;
  }

  async enter(giveawayId: string, discordId: string): Promise<GiveawayRow> {
    const giveaway = await getGiveaway(this.options.db, giveawayId);
    if (!giveaway) throw new NotFoundError("Giveaway not found");
    if (giveaway.status !== "active" && giveaway.status !== "scheduled") throw new ConflictError("This giveaway is not open");
    if (giveaway.endsAt.getTime() <= this.now().getTime()) throw new ConflictError("This giveaway has ended");
    if (!(await enterGiveaway(this.options.db, giveawayId, discordId))) {
      throw new ConflictError("You have already entered");
    }
    return giveaway;
  }

  list(filters: Parameters<typeof listGiveaways>[1]) {
    return listGiveaways(this.options.db, filters);
  }

  /** Ends a giveaway now and draws winners from the current entries. */
  async end(giveawayId: string, actorId: string): Promise<{ giveaway: GiveawayRow; winners: string[] }> {
    const giveaway = await getGiveaway(this.options.db, giveawayId);
    if (!giveaway) throw new NotFoundError("Giveaway not found");
    if (giveaway.status === "ended" || giveaway.status === "cancelled") throw new ConflictError("This giveaway has already finished");
    const entries = await listGiveawayEntries(this.options.db, giveawayId);
    const winners = drawWinners(entries, giveaway.winnerCount);
    const updated = await updateGiveaway(this.options.db, giveawayId, {
      status: "ended",
      endedAt: this.now(),
      winners,
    });
    const content =
      winners.length > 0
        ? `🎉 **${giveaway.title}** ended. Winners: ${winners.map((id) => `<@${id}>`).join(", ")}`
        : `🎉 **${giveaway.title}** ended with no entries.`;
    await this.options.dispatcher
      .dispatch({
        category: "community.giveaway_winner",
        dedupeKey: `giveaway-winners:${giveaway.id}`,
        subject: giveaway.title,
        fallbackChannelId: giveaway.channelId,
        payload: { content, allowedMentions: { users: winners } },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error }, "giveaway result message failed"));
    this.options.logger.info({ giveawayId, actorId, entries: entries.length, winners: winners.length }, "giveaway ended");
    return { giveaway: updated ?? giveaway, winners };
  }

  async cancel(giveawayId: string, actorId: string): Promise<GiveawayRow> {
    const giveaway = await getGiveaway(this.options.db, giveawayId);
    if (!giveaway) throw new NotFoundError("Giveaway not found");
    if (giveaway.status === "ended") throw new ConflictError("An ended giveaway cannot be cancelled");
    const updated = await updateGiveaway(this.options.db, giveawayId, { status: "cancelled", endedAt: this.now() });
    this.options.logger.info({ giveawayId, actorId }, "giveaway cancelled");
    return updated ?? giveaway;
  }

  /**
   * Worker entry point: reminds members about giveaways that end within the
   * next `withinMinutes`. Each giveaway is reminded once.
   */
  async sendEndingReminders(now = this.now(), withinMinutes = 60): Promise<number> {
    const due = await listGiveawaysEndingSoon(this.options.db, now, new Date(now.getTime() + withinMinutes * 60_000));
    let sent = 0;
    for (const giveaway of due) {
      const outcome = await this.options.dispatcher.dispatch({
        category: "community.giveaway_ending",
        dedupeKey: `giveaway-ending:${giveaway.id}`,
        subject: giveaway.title,
        fallbackChannelId: giveaway.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "Giveaway ending soon",
              description: `**${giveaway.title}**\nPrize: ${giveaway.prize}`,
              color: EMBED_COLORS.warning,
              fields: [{ name: "Ends", value: `<t:${Math.floor(giveaway.endsAt.getTime() / 1000)}:R>` }],
            }),
          ],
        },
      });
      if (outcome.status === "sent" || outcome.status === "queued" || outcome.status === "deduplicated") {
        await markGiveawayReminderSent(this.options.db, giveaway.id, now);
        sent += 1;
      }
    }
    return sent;
  }

  /** Worker entry point: ends every giveaway whose deadline has passed. */
  async endDue(now = new Date()): Promise<number> {
    const due = await listDueGiveaways(this.options.db, now);
    for (const giveaway of due) {
      try {
        await this.end(giveaway.id, "system:giveaway");
      } catch (error) {
        this.options.logger.error({ err: error, giveawayId: giveaway.id }, "ending due giveaway failed");
      }
    }
    return due.length;
  }
}
