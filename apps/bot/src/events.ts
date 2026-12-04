import {
  createRaidIncident,
  getActiveRaidIncident,
  getTicketByChannel,
  updateRaidIncident,
  type RaidIncidentRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed } from "@guardian/notifications";
import type { DetectorResult, RaidLevel } from "@guardian/security";
import type { BotContext } from "./context.js";
import { wasMessageDeletedByBot } from "./audit.js";

/* -------------------------------------------------------------------------- */
/* Normalised gateway events                                                   */
/* -------------------------------------------------------------------------- */

export interface MemberJoinEvent {
  userId: string;
  username: string;
  globalName: string | null;
  avatarUrl: string | null;
  hasCustomAvatar: boolean;
  accountCreatedAt: Date;
  joinedAt: Date;
  isBot: boolean;
}

export interface GuildMessageEvent {
  messageId: string;
  channelId: string;
  authorId: string;
  authorIsBot: boolean;
  content: string;
  attachments: { name: string; url: string }[];
  roleIds: string[];
}

export interface MemberRemoveEvent {
  userId: string;
  /** Set when the audit log shows the member was kicked rather than leaving. */
  kicked: boolean;
}

export interface MemberBanEvent {
  userId: string;
}

/** A message the bot saw before it was deleted. */
export interface CachedMessage {
  authorId: string;
  content: string;
  attachmentNames: string[];
}

export interface MessageDeleteEvent {
  messageId: string;
  channelId: string;
  /** Null when the message was not in the bot's recent-message cache. */
  cached: CachedMessage | null;
}

export interface MessageBulkDeleteEvent {
  channelId: string;
  messageIds: string[];
}

export interface MessageUpdateEvent {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  previousContent: string | null;
}

/** A star reaction on a message. */
export interface MessageReactionEvent {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  /** The reaction's emoji as Discord renders it, for example `⭐`. */
  emoji: string;
  /** How many reactions the emoji has, including this one. */
  stars: number;
  userId: string;
  userIsBot: boolean;
}

export interface MemberJoinOutcome {
  raid: RaidLevel;
  verification: string;
}

export interface MessageOutcome {
  deleted: boolean;
  violations: string[];
  levelUp: number | null;
}

export interface EventHandlers {
  memberJoin(event: MemberJoinEvent): Promise<MemberJoinOutcome>;
  message(event: GuildMessageEvent): Promise<MessageOutcome>;
  memberRemove(event: MemberRemoveEvent): Promise<RaidLevel>;
  memberBan(event: MemberBanEvent): Promise<RaidLevel>;
  messageDelete(event: MessageDeleteEvent): Promise<void>;
  messageBulkDelete(event: MessageBulkDeleteEvent): Promise<void>;
  messageUpdate(event: MessageUpdateEvent): Promise<void>;
  reactionAdd(event: MessageReactionEvent): Promise<void>;
}

/** The notification category of each raid detector. */
const RAID_CATEGORIES: Record<RaidIncidentRow["type"], string> = {
  join_flood: "security.mass_join",
  mass_leave: "security.raid_alert",
  mass_ban: "security.raid_alert",
  mass_kick: "security.raid_alert",
  spam_wave: "security.raid_alert",
  other: "security.raid_alert",
  suspicious_admin: "security.suspicious_activity",
};

const RAID_TITLES: Record<string, string> = {
  join_flood: "Join flood detected",
  mass_leave: "Mass leave detected",
  mass_ban: "Mass ban detected",
  mass_kick: "Mass kick detected",
};

const SEVERITY_RANK: Record<RaidIncidentRow["severity"], number> = { low: 0, medium: 1, high: 2, critical: 3 };

function subjectIdsOf(metrics: Record<string, unknown>): string[] {
  const value = metrics.subjectIds;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Records a non-empty detector result as a raid incident.
 *
 * A running incident is extended instead of duplicated, and an alert is sent
 * at most once per cooldown window. Automatic lockdown is opt-in and uses the
 * same snapshot/restore path as a manual lockdown.
 */
async function recordRaid(
  ctx: BotContext,
  type: RaidIncidentRow["type"],
  result: DetectorResult,
): Promise<RaidIncidentRow | null> {
  if (result.level === "none") return null;
  const severity: RaidIncidentRow["severity"] = result.level === "lockdown_candidate" ? "critical" : "medium";
  const existing = await getActiveRaidIncident(ctx.db, type);
  let incident: RaidIncidentRow | null;
  if (existing) {
    const subjectIds = [...new Set([...subjectIdsOf(existing.metrics), ...result.subjectIds])].slice(0, 500);
    incident = await updateRaidIncident(ctx.db, existing.id, {
      severity: SEVERITY_RANK[severity] > SEVERITY_RANK[existing.severity] ? severity : existing.severity,
      metrics: { ...existing.metrics, count: result.count, windowSeconds: result.windowSeconds, subjectIds },
    });
  } else {
    incident = await createRaidIncident(ctx.db, {
      guildId: ctx.guildId,
      type,
      severity,
      startedAt: new Date(),
      detectedBy: "system:raid",
      metrics: { count: result.count, windowSeconds: result.windowSeconds, subjectIds: result.subjectIds.slice(0, 500) },
      actionsTaken: [],
    });
  }
  if (!incident) return null;

  const config = ctx.config.raid;
  if (result.level === "lockdown_candidate" && config.autoLockdown) {
    const verification = await ctx.security.get("verification");
    const activation = await ctx.lockdown.activate({
      guildId: ctx.guildId,
      reason: `Automatic lockdown: ${result.count} events in ${result.windowSeconds}s`,
      actorId: "system:raid",
      config: ctx.config.lockdown,
      raidIncidentId: incident.id,
      unverifiedRoleId: verification.newMemberRoleId,
    });
    if (!activation.alreadyActive) {
      incident = (await updateRaidIncident(ctx.db, incident.id, {
        actionsTaken: [...incident.actionsTaken, "lockdown"],
      })) ?? incident;
    }
  }

  if (ctx.raid.shouldAlert(type)) {
    const bucket = Math.floor(Date.now() / (Math.max(1, config.alertCooldownSeconds) * 1000));
    await ctx.dispatcher.dispatch({
      category: RAID_CATEGORIES[type],
      kind: `raid.${type}`,
      dedupeKey: `raid:${type}:${incident.id}:${bucket}`,
      subject: RAID_TITLES[type] ?? "Raid activity detected",
      fallbackChannelId: config.alertChannelId,
      payload: {
        embeds: [
          buildEmbed({
            title: RAID_TITLES[type] ?? "Raid activity detected",
            description: `${result.count} events in ${result.windowSeconds} seconds.`,
            color: result.level === "lockdown_candidate" ? EMBED_COLORS.critical : EMBED_COLORS.warning,
            fields: [
              { name: "Level", value: result.level, inline: true },
              { name: "Incident", value: incident.id, inline: true },
              { name: "Actions", value: incident.actionsTaken.join(", ") || "alert only" },
            ],
          }),
        ],
      },
    });
  }
  return incident;
}

/** Raid bookkeeping must never block the primary handler. */
async function recordRaidSafely(ctx: BotContext, type: RaidIncidentRow["type"], result: DetectorResult): Promise<void> {
  try {
    await recordRaid(ctx, type, result);
  } catch (error) {
    ctx.logger.error({ err: error, type, level: result.level }, "recording raid activity failed");
  }
}

export function createEventHandlers(ctx: BotContext): EventHandlers {
  return {
    async reactionAdd(event) {
      // A member starring their own message, or a bot reacting, never counts.
      if (event.userIsBot || event.userId === event.authorId) return;
      const config = await ctx.engagement.getConfig();
      if (!config.starboard.enabled || event.emoji !== config.starboard.emoji) return;
      await ctx.engagement.handleStar({
        sourceChannelId: event.channelId,
        sourceMessageId: event.messageId,
        authorDiscordId: event.authorId,
        stars: event.stars,
        content: event.content,
      });
    },

    async memberJoin(event) {
      const raid = ctx.raid.recordJoin(event.userId);
      await recordRaidSafely(ctx, "join_flood", raid);
      const outcome = await ctx.verification.handleMemberJoin({
        discordId: event.userId,
        username: event.username,
        globalName: event.globalName,
        avatarUrl: event.avatarUrl,
        hasCustomAvatar: event.hasCustomAvatar,
        accountCreatedAt: event.accountCreatedAt,
        joinedAt: event.joinedAt,
        // A bot account is recorded and reported to staff, never verified.
        isBot: event.isBot,
        joinedDuringJoinFlood: raid.level !== "none",
      });
      if (!event.isBot) {
        await ctx.dispatcher
          .dispatch({
            category: "community.welcome",
            dedupeKey: `welcome:${event.userId}`,
            subject: event.username,
            payload: {
              content: `Welcome <@${event.userId}> to the server!`,
              allowedMentions: { users: [event.userId] },
            },
          })
          .catch((error: unknown) => ctx.logger.error({ err: error, userId: event.userId }, "welcome message failed"));
      }
      return { raid: raid.level, verification: outcome.outcome };
    },

    async message(event) {
      const none: MessageOutcome = { deleted: false, violations: [], levelUp: null };
      if (event.authorIsBot || event.authorId === ctx.botUserId) return none;

      let deleted = false;
      const violations: string[] = [];
      // Content checks need the privileged intent; without it Discord sends
      // an empty content string and the analyser would see nothing anyway.
      if (ctx.messageContentIntent && event.content.length > 0) {
        const found = ctx.analyzer.analyze({
          authorId: event.authorId,
          channelId: event.channelId,
          content: event.content,
          attachmentNames: event.attachments.map((attachment) => attachment.name),
        });
        if (found.length > 0) {
          const outcome = await ctx.automod.handleMessage(
            {
              messageId: event.messageId,
              channelId: event.channelId,
              authorId: event.authorId,
              content: event.content,
              attachmentNames: event.attachments.map((attachment) => attachment.name),
              roleIds: event.roleIds,
            },
            found,
          );
          deleted = outcome.deleted;
          violations.push(...found.map((violation) => violation.code));
          if (outcome.ruleType === null) {
            // The analyser flagged the message but no AutoMod rule applied to
            // it, so nothing else reported it. At most one alert per member
            // per ten minutes.
            const bucket = Math.floor(Date.now() / 600_000);
            await ctx.dispatcher
              .dispatch({
                category: "security.suspicious_activity",
                dedupeKey: `suspicious:${event.authorId}:${bucket}`,
                subject: event.authorId,
                payload: {
                  embeds: [
                    buildEmbed({
                      title: "Suspicious message flagged",
                      description: `No AutoMod rule handled this message in <#${event.channelId}>.`,
                      color: EMBED_COLORS.warning,
                      fields: [
                        { name: "Member", value: `<@${event.authorId}>`, inline: true },
                        { name: "Signals", value: found.map((violation) => violation.label).join(", ").slice(0, 1024) },
                        { name: "Excerpt", value: event.content.slice(0, 500) || "(no text)" },
                      ],
                    }),
                  ],
                },
              })
              .catch((error: unknown) => ctx.logger.error({ err: error, authorId: event.authorId }, "suspicious activity alert failed"));
          }
        }
      }
      if (deleted) return { deleted, violations, levelUp: null };

      const ticket = await getTicketByChannel(ctx.db, event.channelId);
      if (ticket) {
        const isStaff = (await ctx.authz.getHighestRank(event.authorId)) > 0;
        await ctx.tickets.recordMessage({
          channelId: event.channelId,
          discordMessageId: event.messageId,
          authorId: event.authorId,
          authorIsStaff: isStaff,
          content: event.content,
          attachments: event.attachments,
        });
      }

      const levelUp = await ctx.engagement.handleMessage(event.authorId, false);
      return { deleted, violations, levelUp: levelUp?.level ?? null };
    },

    async memberRemove(event) {
      const result = event.kicked ? ctx.raid.recordKick(event.userId) : ctx.raid.recordLeave(event.userId);
      await recordRaidSafely(ctx, event.kicked ? "mass_kick" : "mass_leave", result);
      await ctx.dispatcher
        .dispatch({
          category: "community.goodbye",
          dedupeKey: `goodbye:${event.userId}`,
          subject: event.userId,
          payload: { content: `<@${event.userId}> ${event.kicked ? "was removed from" : "left"} the server.` },
        })
        .catch((error: unknown) => ctx.logger.error({ err: error, userId: event.userId }, "goodbye message failed"));
      return result.level;
    },

    async memberBan(event) {
      const result = ctx.raid.recordBan(event.userId);
      await recordRaidSafely(ctx, "mass_ban", result);
      return result.level;
    },

    async messageDelete(event) {
      if (event.cached && event.cached.authorId === ctx.botUserId) return;
      // A message the bot itself removed (AutoMod, a purge) is already
      // recorded as a moderation case.
      if (await wasMessageDeletedByBot(ctx, event.messageId).catch(() => false)) return;
      const config = await ctx.moderation.getConfig();
      const fields = [{ name: "Channel", value: `<#${event.channelId}>`, inline: true }];
      if (event.cached) {
        fields.unshift({ name: "Author", value: `<@${event.cached.authorId}>`, inline: true });
      } else {
        fields.unshift({ name: "Author", value: "unknown (the message was not in the bot's cache)", inline: true });
      }
      await ctx.dispatcher.dispatch({
        category: "moderation.message_delete",
        kind: "moderation.message_delete",
        dedupeKey: `message-delete:${event.messageId}`,
        subject: `Message ${event.messageId}`,
        fallbackChannelId: config.modLogChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "Message deleted",
              color: EMBED_COLORS.neutral,
              fields: [
                ...fields,
                { name: "Content", value: event.cached ? event.cached.content.slice(0, 1024) || "(no text)" : "(unknown)" },
                ...(event.cached && event.cached.attachmentNames.length > 0
                  ? [{ name: "Attachments", value: event.cached.attachmentNames.join(", ").slice(0, 1024) }]
                  : []),
              ],
            }),
          ],
        },
      });
    },

    async messageBulkDelete(event) {
      if (event.messageIds.length === 0) return;
      const config = await ctx.moderation.getConfig();
      const newest = [...event.messageIds].sort().at(-1) ?? "none";
      await ctx.dispatcher.dispatch({
        category: "moderation.message_delete",
        kind: "moderation.message_bulk_delete",
        dedupeKey: `message-bulk-delete:${event.channelId}:${newest}:${event.messageIds.length}`,
        subject: `${event.messageIds.length} messages in #${event.channelId}`,
        fallbackChannelId: config.modLogChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "Messages deleted in bulk",
              description: `${event.messageIds.length} message(s) were deleted in <#${event.channelId}>.`,
              color: EMBED_COLORS.neutral,
            }),
          ],
        },
      });
    },

    async messageUpdate(event) {
      if (event.authorId === ctx.botUserId) return;
      if (event.previousContent !== null && event.previousContent === event.content) return;
      const config = await ctx.moderation.getConfig();
      await ctx.dispatcher.dispatch({
        category: "moderation.message_edit",
        kind: "moderation.message_edit",
        dedupeKey: `message-edit:${event.messageId}:${Date.now()}`,
        subject: `Message ${event.messageId}`,
        fallbackChannelId: config.modLogChannelId,
        payload: {
          embeds: [
            buildEmbed({
              title: "Message edited",
              color: EMBED_COLORS.neutral,
              fields: [
                { name: "Author", value: `<@${event.authorId}>`, inline: true },
                { name: "Channel", value: `<#${event.channelId}>`, inline: true },
                { name: "Before", value: event.previousContent === null ? "(not in the bot's cache)" : event.previousContent.slice(0, 1024) || "(no text)" },
                { name: "After", value: event.content.slice(0, 1024) || "(no text)" },
              ],
            }),
          ],
        },
      });
    },
  };
}
