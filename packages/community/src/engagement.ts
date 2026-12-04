import { eq } from "drizzle-orm";
import {
  achievements as achievementsTable,
  addXp,
  castPollVote,
  createPoll,
  findRoleConfigsForMessage,
  getLevelLeaderboard,
  getLevelProfile,
  getPoll,
  getPollResults,
  grantAchievement,
  levelProfiles,
  listAchievements,
  listMemberAchievements,
  recordMessage,
  updatePoll,
  type AchievementRow,
  type Database,
  type LevelProfileRow,
  type PollRow,
  type RoleConfigRow,
  type SettingsRepository,
} from "@guardian/database";
import { NotFoundError, ValidationError, sanitizePlainText, type DiscordGateway, type Logger } from "@guardian/shared";
import { COMMUNITY_SETTINGS_KEY, CommunityConfigSchema, type CommunityConfig } from "./config.js";

export interface EngagementServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  logger: Logger;
  guildId: string;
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
    if (config.levels.announceChannelId) {
      await this.options.discord
        .sendChannelMessage(config.levels.announceChannelId, {
          content: `<@${discordId}> reached level ${newLevel}!`,
          allowedMentions: { users: [discordId] },
        })
        .catch((error: unknown) => this.options.logger.warn({ err: error, discordId }, "level-up announcement failed"));
    }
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
    return createPoll(this.options.db, {
      guildId: this.options.guildId,
      channelId: input.channelId,
      question,
      options: options.map((option, index) => ({ id: `opt${index + 1}`, label: option })),
      multipleChoice: input.multipleChoice,
      anonymous: input.anonymous,
      endsAt: input.endsAt ?? null,
      createdBy: input.createdBy,
    });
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

  /* --------------------------- reaction roles ----------------------------- */

  /** Role options attached to a reaction-role message. */
  rolesForMessage(messageId: string): Promise<RoleConfigRow[]> {
    return findRoleConfigsForMessage(this.options.db, messageId);
  }
}
