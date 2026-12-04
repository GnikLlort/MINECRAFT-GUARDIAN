import { AuditLogEvent } from "discord.js";
import type { BotContext } from "./context.js";

/** How long after an audit-log entry it is still accepted as evidence. */
const EVIDENCE_MS = 15_000;

/** True when the audit log shows that the member was kicked just now. */
export async function wasKicked(ctx: BotContext, userId: string): Promise<boolean> {
  const entries = await ctx.discord.getAuditLogs({ type: AuditLogEvent.MemberKick, limit: 10 });
  const cutoff = Date.now() - EVIDENCE_MS;
  return entries.some((entry) => entry.targetId === userId && Date.parse(entry.createdAt) >= cutoff);
}

/**
 * True when the audit log shows that the bot itself deleted the message.
 * Used to avoid logging a second time what AutoMod or a purge already
 * recorded as a moderation case.
 */
export async function wasMessageDeletedByBot(ctx: BotContext, messageId: string): Promise<boolean> {
  const entries = await ctx.discord.getAuditLogs({ type: AuditLogEvent.MessageDelete, limit: 10 });
  const cutoff = Date.now() - EVIDENCE_MS;
  return entries.some(
    (entry) => entry.actorId === ctx.botUserId && entry.targetId === messageId && Date.parse(entry.createdAt) >= cutoff,
  );
}
