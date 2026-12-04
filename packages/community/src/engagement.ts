import { eq } from "drizzle-orm";
import {
  currentGuildId,
  achievements as achievementsTable,
  addXp,
  castPollVote,
  createEvent,
  createPoll,
  createSuggestion,
  findRoleConfigsForMessage,
  getLevelLeaderboard,
  getLevelProfile,
  getPoll,
  getPollResults,
  getStarboardEntry,
  getSuggestion,
  grantAchievement,
  levelProfiles,
  listAchievements,
  listEventsStartingSoon,
  listMemberAchievements,
  listSuggestions,
  recordMessage,
  updateEvent,
  updatePoll,
  updateSuggestion,
  upsertStarboardEntry,
  voteSuggestion,
  type AchievementRow,
  type Database,
  type EventRow,
  type LevelProfileRow,
  type PollRow,
  type RoleConfigRow,
  type SettingsRepository,
  type StarboardEntryRow,
  type SuggestionRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import { NotFoundError, ValidationError, sanitizePlainText, type DiscordGateway, type Logger } from "@guardian/shared";
import { COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, type CommunityConfig } from "./config.js";

export interface EngagementServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  logger: Logger;
  guildId: string;
  /** Resolves the destination of every community notification. */
  dispatcher: NotificationDispatcher;
  /**
   * Pays a reward through the economy. Runs after the database transaction
   * has committed, so a failed payment never rolls XP back.
   */
  onReward?: (input: { discordId: string; amount: number; idempotencyKey: string; reason: string }) => Promise<void>;
  now?: () => Date;
}

/** XP needed to reach `level` from zero. Triangular progression. */
export function xpForLevel(level: number): number {
  return Math.max(0, level) * Math.max(0, level + 1) * 25;
}

export function levelForXp(xp: number): number {
  let level = 0;
  while (xpForLevel(level + 1) <= xp) level += 1;
  return level;
}

/**
 * Levelling, achievements, polls and reaction roles.
 *
 * XP is only awarded for messages that pass the cooldown, and the level is
 * derived from the stored XP rather than from a counter, so the two cannot
 * drift apart.
 */
export class EngagementService {
  private readonly now: () => Date;

  constructor(private readonly options: EngagementServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  getConfig(): Promise<CommunityConfig> {
    return this.options.settings.get(COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, CommunityConfigSchema.parse(undefined));
  }

  profile(discordId: string): Promise<LevelProfileRow | null> {
    return getLevelProfile(this.options.db, discordId);
  }

  leaderboard(limit = 25): Promise<LevelProfileRow[]> {
    return getLevelLeaderboard(this.options.db, limit);
  }

  /**
   * Called for every guild message. Returns the new level when the member
   * levelled up, otherwise null. Messages inside the cooldown still count
   * toward the message total but earn no XP.
   */
  async handleMessage(discordId: string, isBot: boolean): Promise<{ level: number; reward: number } | null> {
    const config = await this.getConfig();
    if (!config.levels.enabled || isBot) return null;
    const now = this.now();

    const newLevel = await this.options.db.transaction(async (tx) => {
      const profile = await getLevelProfile(tx, discordId);
      const cooldownMs = config.levels.cooldownSeconds * 1000;
      if (profile && cooldownMs > 0 && profile.lastXpAt && now.getTime() - profile.lastXpAt.getTime() < cooldownMs) {
        await recordMessage(tx, discordId, now);
        return null;
      }
      const span = config.levels.xpPerMessageMax - config.levels.xpPerMessageMin;
      const xp = config.levels.xpPerMessageMin + Math.floor(Math.random() * (span + 1));
      const previousLevel = profile?.level ?? 0;
      const level = levelForXp((profile?.xp ?? 0) + xp);
      await addXp(tx, discordId, xp, level, now);
      return level > previousLevel ? level : null;
    });
    if (newLevel === null) return null;

    // Side effects only after the XP write has committed.
    const reward = config.levels.levelUpCoins;
    if (reward > 0) {
      await this.payReward(discordId, reward, `levelup:${discordId}:${newLevel}`, `Level ${newLevel} reward`);
    }
    await this.options.dispatcher
      .dispatch({
        category: "community.level_up",
        dedupeKey: `levelup:${discordId}:${newLevel}`,
        subject: discordId,
        fallbackChannelId: config.levels.announceChannelId,
        payload: {
          content: `<@${discordId}> reached level ${newLevel}!`,
          allowedMentions: { users: [discordId] },
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, discordId }, "level-up announcement failed"));
    return { level: newLevel, reward };
  }

  /** Level derived from the stored XP, so a drifted level can be repaired. */
  async recalculateLevel(discordId: string): Promise<LevelProfileRow | null> {
    const profile = await getLevelProfile(this.options.db, discordId);
    if (!profile) return null;
    const level = levelForXp(profile.xp);
    if (level === profile.level) return profile;
    await this.options.db.update(levelProfiles).set({ level, updatedAt: this.now() }).where(eq(levelProfiles.discordId, discordId));
    return getLevelProfile(this.options.db, discordId);
  }

  achievements(): Promise<AchievementRow[]> {
    return listAchievements(this.options.db, true);
  }

  memberAchievements(discordId: string): Promise<AchievementRow[]> {
    return listMemberAchievements(this.options.db, discordId);
  }

  /** Grants an achievement once. Returns false when it was already granted. */
  async grant(discordId: string, achievementId: string): Promise<boolean> {
    const granted = await grantAchievement(this.options.db, discordId, achievementId);
    if (!granted) return false;
    const rows = await this.options.db.select().from(achievementsTable).where(eq(achievementsTable.id, achievementId));
    const achievement = rows[0];
    if (!achievement) return true;
    if (achievement.rewardCoins > 0) {
      await this.payReward(discordId, achievement.rewardCoins, `achievement:${discordId}:${achievementId}`, `Achievement: ${achievement.name}`);
    }
    if (achievement.rewardRoleId) {
      await this.options.discord
        .addMemberRole(discordId, achievement.rewardRoleId, `Guardian achievement: ${achievement.name}`.slice(0, 512))
        .catch((error: unknown) => this.options.logger.warn({ err: error, discordId, achievementId }, "achievement role grant failed"));
    }
    return true;
  }

  private async payReward(discordId: string, amount: number, idempotencyKey: string, reason: string): Promise<void> {
    if (!this.options.onReward) return;
    try {
      await this.options.onReward({ discordId, amount, idempotencyKey, reason });
    } catch (error) {
      // The XP or achievement is already stored; the payment is idempotent and
      // can be retried, so a failure here is logged rather than thrown.
      this.options.logger.error({ err: error, discordId, idempotencyKey }, "community reward payment failed");
    }
  }

  /* ------------------------------- polls ---------------------------------- */

  async createPoll(input: {
    channelId: string;
    question: string;
    options: string[];
    multipleChoice: boolean;
    anonymous: boolean;
    endsAt?: Date | null;
    createdBy: string;
  }): Promise<PollRow> {
    const question = sanitizePlainText(input.question, 200);
    if (question.length < 3) throw new ValidationError("Question must be at least 3 characters");
    const options = input.options.map((option) => sanitizePlainText(option, 100)).filter((option) => option.length > 0);
    if (options.length < 2 || options.length > 10) throw new ValidationError("A poll needs between 2 and 10 options");
    if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) {
      throw new ValidationError("Poll options must be unique");
    }
    if (input.endsAt && input.endsAt.getTime() <= this.now().getTime()) {
      throw new ValidationError("A poll must end in the future");
    }
    const poll = await createPoll(this.options.db, {
      guildId: currentGuildId() ?? this.options.guildId,
      channelId: input.channelId,
      question,
      options: options.map((option, index) => ({ id: `opt${index + 1}`, label: option })),
      multipleChoice: input.multipleChoice,
      anonymous: input.anonymous,
      endsAt: input.endsAt ?? null,
      createdBy: input.createdBy,
    });
    await this.options.dispatcher
      .dispatch({
        category: "community.poll",
        dedupeKey: `poll:${poll.id}`,
        subject: question,
        fallbackChannelId: poll.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "New poll",
              description: question,
              color: EMBED_COLORS.info,
              fields: [
                { name: "Options", value: poll.options.map((option, index) => `${index + 1}. ${option.label}`).join("\n").slice(0, 1024) },
                ...(poll.endsAt ? [{ name: "Ends", value: `<t:${Math.floor(poll.endsAt.getTime() / 1000)}:R>` }] : []),
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, pollId: poll.id }, "poll announcement failed"));
    return poll;
  }

  /** Announces the result of a closed poll. Called by the worker. */
  async announcePollResults(poll: PollRow, results: Record<string, number>): Promise<void> {
    const fields = poll.options.map((option) => ({
      name: option.label.slice(0, 256),
      value: `${results[option.id] ?? 0} vote(s)`,
      inline: true,
    }));
    await this.options.dispatcher
      .dispatch({
        category: "community.poll_results",
        dedupeKey: `poll-results:${poll.id}`,
        subject: poll.question,
        fallbackChannelId: poll.channelId,
        payload: {
          embeds: [buildEmbed({ title: "Poll closed", description: poll.question, color: EMBED_COLORS.neutral, fields })],
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, pollId: poll.id }, "poll result message failed"));
  }

  /** Replaces the member's votes and returns the new tally. */
  async vote(input: { pollId: string; discordId: string; optionIds: string[] }): Promise<Record<string, number>> {
    const poll = await getPoll(this.options.db, input.pollId);
    if (!poll) throw new NotFoundError("Poll not found");
    if (poll.status !== "active") throw new ValidationError("This poll is closed");
    if (poll.endsAt && poll.endsAt.getTime() <= this.now().getTime()) throw new ValidationError("This poll has ended");
    const ok = await this.options.db.transaction((tx) => castPollVote(tx, input.pollId, input.discordId, input.optionIds));
    if (!ok) throw new ValidationError("Invalid poll option");
    return getPollResults(this.options.db, input.pollId);
  }

  async closePoll(pollId: string): Promise<{ poll: PollRow; results: Record<string, number> }> {
    const poll = await getPoll(this.options.db, pollId);
    if (!poll) throw new NotFoundError("Poll not found");
    const updated = (await updatePoll(this.options.db, pollId, { status: "closed", closedAt: this.now() })) ?? poll;
    return { poll: updated, results: await getPollResults(this.options.db, pollId) };
  }

  results(pollId: string): Promise<Record<string, number>> {
    return getPollResults(this.options.db, pollId);
  }

  /* ----------------------------- suggestions ------------------------------ */

  async submitSuggestion(input: { authorId: string; content: string }): Promise<SuggestionRow> {
    const config = await this.getConfig();
    const content = sanitizePlainText(input.content, 1000);
    if (content.length < 5) throw new ValidationError("A suggestion must be at least 5 characters");
    const suggestion = await createSuggestion(this.options.db, {
      guildId: currentGuildId() ?? this.options.guildId,
      channelId: config.suggestions.channelId,
      authorDiscordId: input.authorId,
      content,
    });
    await this.options.dispatcher
      .dispatch({
        category: "community.suggestion",
        dedupeKey: `suggestion:${suggestion.id}`,
        subject: content.slice(0, 100),
        fallbackChannelId: config.suggestions.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "New suggestion",
              description: content,
              color: EMBED_COLORS.info,
              fields: [{ name: "From", value: `<@${input.authorId}>`, inline: true }],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, suggestionId: suggestion.id }, "suggestion announcement failed"));
    return suggestion;
  }

  async reviewSuggestion(input: {
    suggestionId: string;
    reviewerId: string;
    status: "approved" | "denied" | "implemented" | "considered";
    response?: string;
  }): Promise<SuggestionRow> {
    const existing = await getSuggestion(this.options.db, input.suggestionId);
    if (!existing) throw new NotFoundError("Suggestion not found");
    if (existing.status !== "pending") throw new ValidationError("This suggestion has already been reviewed");
    const response = input.response ? sanitizePlainText(input.response, 500) : null;
    const updated = await updateSuggestion(this.options.db, existing.id, {
      status: input.status,
      staffResponse: response,
      reviewedBy: input.reviewerId,
      reviewedAt: this.now(),
    });
    if (!updated) throw new NotFoundError("Suggestion not found");
    const config = await this.getConfig();
    await this.options.dispatcher
      .dispatch({
        category: "community.suggestion_status",
        dedupeKey: `suggestion-status:${updated.id}`,
        subject: existing.content.slice(0, 100),
        fallbackChannelId: config.suggestions.channelId ?? existing.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `Suggestion ${input.status}`,
              description: existing.content,
              color: input.status === "approved" || input.status === "implemented" ? EMBED_COLORS.success : EMBED_COLORS.neutral,
              fields: [
                { name: "From", value: `<@${existing.authorDiscordId}>`, inline: true },
                { name: "Reviewed by", value: `<@${input.reviewerId}>`, inline: true },
                ...(response ? [{ name: "Response", value: response }] : []),
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, suggestionId: updated.id }, "suggestion status message failed"));
    return updated;
  }

  async voteSuggestion(suggestionId: string, discordId: string, value: 1 | -1): Promise<SuggestionRow> {
    return this.options.db.transaction((tx) => voteSuggestion(tx, suggestionId, discordId, value));
  }

  listSuggestions(filters: Parameters<typeof listSuggestions>[1]) {
    return listSuggestions(this.options.db, filters);
  }

  /* ------------------------------ starboard ------------------------------- */

  /**
   * Records the star count of a message and posts it to the starboard the
   * first time it reaches the threshold.
   */
  async handleStar(input: {
    sourceChannelId: string;
    sourceMessageId: string;
    authorDiscordId: string;
    stars: number;
    content: string;
  }): Promise<StarboardEntryRow | null> {
    const config = await this.getConfig();
    if (!config.starboard.enabled) return null;
    const entry = await upsertStarboardEntry(this.options.db, {
      guildId: currentGuildId() ?? this.options.guildId,
      sourceChannelId: input.sourceChannelId,
      sourceMessageId: input.sourceMessageId,
      authorDiscordId: input.authorDiscordId,
      stars: input.stars,
    });
    if (input.stars < config.starboard.threshold) return entry;
    // Already posted, or not posted yet: the de-duplication key makes the
    // announcement happen once per message however often stars change.
    await this.options.dispatcher
      .dispatch({
        category: "community.starboard",
        dedupeKey: `starboard:${input.sourceMessageId}`,
        subject: `Message ${input.sourceMessageId}`,
        fallbackChannelId: config.starboard.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `${config.starboard.emoji} ${input.stars}`,
              description: input.content.slice(0, 4096) || "(no text)",
              color: EMBED_COLORS.warning,
              fields: [
                { name: "Author", value: `<@${input.authorDiscordId}>`, inline: true },
                { name: "Channel", value: `<#${input.sourceChannelId}>`, inline: true },
              ],
            }),
          ],
        },
      })
      .catch((error: unknown) => this.options.logger.warn({ err: error, messageId: input.sourceMessageId }, "starboard post failed"));
    return entry;
  }

  starboardEntry(sourceMessageId: string): Promise<StarboardEntryRow | null> {
    return getStarboardEntry(this.options.db, sourceMessageId);
  }

  /* -------------------------------- events -------------------------------- */

  async createEvent(input: {
    title: string;
    description?: string | null;
    location?: string | null;
    startsAt: Date;
    endsAt?: Date | null;
    channelId?: string | null;
    createdBy: string;
  }): Promise<EventRow> {
    const title = sanitizePlainText(input.title, 100);
    if (title.length < 3) throw new ValidationError("Title must be at least 3 characters");
    if (input.startsAt.getTime() <= this.now().getTime()) throw new ValidationError("An event must start in the future");
    if (input.endsAt && input.endsAt.getTime() <= input.startsAt.getTime()) {
      throw new ValidationError("The event must end after it starts");
    }
    return createEvent(this.options.db, {
      guildId: currentGuildId() ?? this.options.guildId,
      channelId: input.channelId ?? null,
      title,
      description: input.description ? sanitizePlainText(input.description, 1000) : null,
      location: input.location ? sanitizePlainText(input.location, 200) : null,
      startsAt: input.startsAt,
      endsAt: input.endsAt ?? null,
      createdBy: input.createdBy,
    });
  }

  /**
   * Reminds members about events that start within the next hour. Each event
   * is reminded once; `reminderSentAt` records that.
   */
  async sendEventReminders(now = this.now()): Promise<number> {
    const due = await listEventsStartingSoon(this.options.db, now, new Date(now.getTime() + 3_600_000));
    let sent = 0;
    for (const event of due) {
      const outcome = await this.options.dispatcher.dispatch({
        category: "community.event",
        kind: "community.event_reminder",
        dedupeKey: `event-reminder:${event.id}`,
        subject: event.title,
        fallbackChannelId: event.channelId,
        payload: {
          embeds: [
            buildEmbed({
              title: `Starting soon: ${event.title}`,
              description: event.description ?? undefined,
              color: EMBED_COLORS.info,
              fields: [
                { name: "Starts", value: `<t:${Math.floor(event.startsAt.getTime() / 1000)}:R>`, inline: true },
                ...(event.location ? [{ name: "Location", value: event.location, inline: true }] : []),
              ],
            }),
          ],
        },
      });
      if (outcome.status === "sent" || outcome.status === "queued" || outcome.status === "deduplicated") {
        await updateEvent(this.options.db, event.id, { reminderSentAt: now });
        sent += 1;
      }
    }
    return sent;
  }

  /* --------------------------- reaction roles ----------------------------- */

  /** Role options attached to a reaction-role message. */
  rolesForMessage(messageId: string): Promise<RoleConfigRow[]> {
    return findRoleConfigsForMessage(this.options.db, messageId);
  }
}
