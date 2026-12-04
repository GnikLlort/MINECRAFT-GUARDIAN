/**
 * The notification catalog.
 *
 * Every notification the application can send belongs to exactly one
 * category. A category is the unit the owner configures in the dashboard:
 * one destination channel and one enable switch per category.
 *
 * `sensitive` categories must never be delivered to a channel that ordinary
 * members can read, and they never fall back to another channel when no
 * destination is configured: the event is recorded as skipped instead, so
 * the gap is visible in the notification history.
 */

export type NotificationGroup = "community" | "security" | "moderation" | "minecraft" | "tickets";

export const NOTIFICATION_GROUPS: { id: NotificationGroup; label: string; description: string }[] = [
  { id: "community", label: "Community", description: "Level-ups, giveaways, polls, suggestions, starboard and welcome messages." },
  { id: "security", label: "Security", description: "Raid detection, lockdown, verification and suspicious activity." },
  { id: "moderation", label: "Moderation", description: "Cases, warnings, message logs, appeals and AutoMod actions." },
  { id: "minecraft", label: "Minecraft", description: "Server outages, recoveries, monitoring errors and maintenance." },
  { id: "tickets", label: "Tickets and support", description: "Ticket lifecycle notifications and support activity." },
];

export interface NotificationCategoryDefinition {
  id: string;
  group: NotificationGroup;
  label: string;
  description: string;
  /** Staff-only content: the destination must not be readable by every member. */
  sensitive: boolean;
  /** False when the application has no code path that emits this category yet. */
  active: boolean;
}

function category(
  group: NotificationGroup,
  id: string,
  label: string,
  description: string,
  options: { sensitive?: boolean; active?: boolean } = {},
): NotificationCategoryDefinition {
  return {
    id: `${group}.${id}`,
    group,
    label,
    description,
    sensitive: options.sensitive ?? (group === "security" || group === "moderation" || group === "tickets"),
    active: options.active ?? true,
  };
}

export const NOTIFICATION_CATEGORIES: readonly NotificationCategoryDefinition[] = [
  /* Community */
  category("community", "level_up", "Level-up announcements", "Posted when a member reaches a new level."),
  category("community", "giveaway", "Giveaway announcements", "Posted when a giveaway starts."),
  category("community", "giveaway_winner", "Giveaway winner announcements", "Posted when a giveaway ends and winners are drawn."),
  category("community", "giveaway_ending", "Giveaway ending notifications", "Reminder posted shortly before a giveaway ends."),
  category("community", "poll", "Poll announcements", "Posted when a poll opens."),
  category("community", "poll_results", "Poll results", "Posted when a poll closes."),
  category("community", "event", "Community events and reminders", "Scheduled announcements and event reminders."),
  category("community", "suggestion", "Suggestions", "Posted when a member submits a suggestion."),
  category("community", "suggestion_status", "Suggestion status updates", "Posted when staff accept or decline a suggestion."),
  category("community", "starboard", "Starboard posts", "Posted when a message reaches the star threshold."),
  category("community", "welcome", "Welcome messages", "Posted when a member joins the server."),
  category("community", "goodbye", "Goodbye messages", "Posted when a member leaves the server."),
  category("community", "economy", "Virtual economy announcements", "No economy announcement is sent by the application yet.", { active: false }),

  /* Security */
  category("security", "raid_alert", "Raid detection alerts", "Mass leave, mass ban and mass kick detection."),
  category("security", "mass_join", "Mass-join alerts", "Join flood detection."),
  category("security", "lockdown", "Anti-raid lockdown notifications", "Posted when a lockdown is activated."),
  category("security", "lockdown_restored", "Lockdown restoration notifications", "Posted when a lockdown is released."),
  category("security", "suspicious_account", "Suspicious account alerts", "Members held for review, additional checks and quarantine."),
  category("security", "captcha", "CAPTCHA and verification alerts", "Failed and exhausted CAPTCHA attempts."),
  category("security", "bot_detection", "Bot detection alerts", "Posted when a bot account joins the server."),
  category("security", "suspicious_activity", "Suspicious activity notifications", "Messages the analyser flagged that no AutoMod rule handled."),
  category("security", "verification_link", "Verification links", "A member's verification link when their direct messages are closed.", {
    sensitive: false,
  }),

  /* Moderation */
  category("moderation", "ban", "Ban notifications", "Ban and unban cases."),
  category("moderation", "kick", "Kick notifications", "Kick cases."),
  category("moderation", "timeout", "Timeout and untimeout notifications", "Timeout and untimeout cases."),
  category("moderation", "warning", "Warning notifications", "Warnings and removed warnings."),
  category("moderation", "message_delete", "Message deletion logs", "Deleted and bulk-deleted messages, including purges."),
  category("moderation", "message_edit", "Message edit logs", "Edited messages with the content before and after."),
  category("moderation", "case_update", "Moderation case updates", "Notes, purges, slowmode changes and case edits."),
  category("moderation", "appeal", "Appeal submissions", "Posted when a member appeals a case."),
  category("moderation", "appeal_decision", "Appeal decisions", "Posted when an appeal is approved or denied."),
  category("moderation", "automod", "AutoMod actions", "Every message an AutoMod rule acted on."),

  /* Minecraft */
  category("minecraft", "offline", "Server offline alerts", "Default destination for servers without their own channel.", { sensitive: false }),
  category("minecraft", "recovery", "Server recovery alerts", "Default destination for servers without their own channel.", { sensitive: false }),
  category("minecraft", "error", "Server monitoring errors", "Unreadable status responses and monitoring failures.", { sensitive: false }),
  category("minecraft", "maintenance", "Server maintenance notifications", "Maintenance windows that were scheduled, started or ended.", { sensitive: false }),
  category("minecraft", "status_update", "Server status updates", "Periodic status summary for servers that opt in.", { sensitive: false }),

  /* Tickets */
  category("tickets", "new", "New ticket notifications", "Posted when a member opens a ticket."),
  category("tickets", "assignment", "Ticket assignment notifications", "Posted when a staff member claims a ticket."),
  category("tickets", "escalation", "Ticket escalation notifications", "Posted when a ticket is escalated."),
  category("tickets", "closure", "Ticket closure notifications", "Posted when a ticket is closed."),
  category("tickets", "support_activity", "Support team activity logs", "Every ticket lifecycle event."),
] as const;

export type NotificationCategoryId = (typeof NOTIFICATION_CATEGORIES)[number]["id"];

const BY_ID = new Map<string, NotificationCategoryDefinition>(
  NOTIFICATION_CATEGORIES.map((definition) => [definition.id, definition]),
);

export function getNotificationCategory(id: string): NotificationCategoryDefinition | null {
  return BY_ID.get(id) ?? null;
}

export function isNotificationCategory(id: unknown): id is NotificationCategoryId {
  return typeof id === "string" && BY_ID.has(id);
}

export function categoriesByGroup(): { group: NotificationGroup; label: string; description: string; categories: NotificationCategoryDefinition[] }[] {
  return NOTIFICATION_GROUPS.map((group) => ({
    group: group.id,
    label: group.label,
    description: group.description,
    categories: NOTIFICATION_CATEGORIES.filter((definition) => definition.group === group.id),
  }));
}

/** Permission names a destination channel needs before notifications can be delivered. */
export const DELIVERY_PERMISSIONS = ["ViewChannel", "SendMessages", "EmbedLinks"] as const;
