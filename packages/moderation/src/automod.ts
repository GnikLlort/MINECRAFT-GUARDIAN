import {
  currentGuildId,
  listAutomodRules,
  writeAuditLog,
  type AutomodRuleRow,
  type Database,
} from "@guardian/database";
import type { DiscordGateway, Logger } from "@guardian/shared";
import type { ModerationService } from "./service.js";

/** Structural match for `SpamViolation` from `@guardian/security`. */
export interface MessageViolation {
  code: string;
  label: string;
  detail: string;
}

export interface AutomodMessage {
  messageId: string;
  channelId: string;
  authorId: string;
  content: string;
  attachmentNames: string[];
  roleIds: string[];
}

export interface AutomodOutcome {
  /** The rule type whose action was applied, or null when nothing matched. */
  ruleType: AutomodRuleRow["type"] | null;
  action: AutomodRuleRow["action"] | null;
  caseNumber: number | null;
  deleted: boolean;
}

const VIOLATION_TO_RULE_TYPES: Record<string, AutomodRuleRow["type"][]> = {
  flood: ["flood", "spam"],
  repeated_message: ["repeated_message", "spam"],
  caps: ["caps", "spam"],
  mention_spam: ["mention", "spam"],
  invite: ["invite"],
  suspicious_link: ["phishing", "suspicious_link"],
  banned_word: ["banned_word"],
  scam_phrase: ["scam_phrase", "phishing"],
  blocked_attachment: ["attachment"],
};

const ACTION_SEVERITY: Record<AutomodRuleRow["action"], number> = {
  log_only: 0,
  delete: 1,
  warn: 2,
  timeout: 3,
  kick: 4,
};

/** Audit-log actor for automated actions. */
const SYSTEM_ACTOR = "system:automod";

/**
 * Applies automod rules to messages that the analyser flagged.
 *
 * Properties:
 *   - The owner, staff (anyone with an application role above MEMBER), members
 *     with an exempt role and messages in exempt channels are never touched.
 *   - A rule can delete, warn, time out or kick. There is no automatic ban.
 *   - One message produces at most one case: the most severe matching rule.
 */
export class AutomodService {
  constructor(
    private readonly db: Database,
    private readonly discord: DiscordGateway,
    private readonly moderation: ModerationService,
    private readonly logger: Logger,
    /** True when the account owns the active tenant. */
    private readonly isOwner: (discordId: string) => Promise<boolean>,
    private readonly guildId: string,
    private readonly staffCheck: (discordId: string) => Promise<boolean>,
    /** Discord user ID of the bot; automated cases are attributed to it. */
    private readonly botUserId: string,
  ) {}

  async handleMessage(message: AutomodMessage, violations: MessageViolation[]): Promise<AutomodOutcome> {
    const none: AutomodOutcome = { ruleType: null, action: null, caseNumber: null, deleted: false };
    if (violations.length === 0) return none;
    if (await this.isOwner(message.authorId)) return none;

    const config = await this.moderation.getConfig();
    if (!config.automod.enabled) return none;
    if (config.automod.exemptChannelIds.includes(message.channelId)) return none;
    if (message.roleIds.some((roleId) => config.automod.exemptRoleIds.includes(roleId))) return none;
    if (await this.staffCheck(message.authorId)) return none;

    const rules = await listAutomodRules(this.db, currentGuildId() ?? this.guildId, true);
    const matched = new Map<AutomodRuleRow["type"], AutomodRuleRow>();
    for (const violation of violations) {
      const candidates = VIOLATION_TO_RULE_TYPES[violation.code] ?? [];
      for (const rule of rules) {
        if (candidates.includes(rule.type)) matched.set(rule.type, rule);
      }
    }
    if (matched.size === 0) return none;

    const rule = [...matched.values()].sort(
      (a, b) => ACTION_SEVERITY[b.action] - ACTION_SEVERITY[a.action],
    )[0];
    if (!rule) return none;

    const evidence = {
      channelId: message.channelId,
      messageId: message.messageId,
      messageExcerpt: message.content.slice(0, config.evidenceMaxLength),
      automodRuleId: rule.id,
    };
    const reason =
      `Automod (${rule.name}): ${violations.map((violation) => violation.label).join(", ")}`.slice(0, 500);

    let deleted = false;
    if (config.automod.deleteMessages && rule.action !== "log_only") {
      try {
        await this.discord.deleteChannelMessage(
          message.channelId,
          message.messageId,
          `Guardian automod: ${rule.name}`.slice(0, 512),
        );
        deleted = true;
      } catch (error) {
        this.logger.warn(
          { err: error, messageId: message.messageId },
          "automod could not delete the message",
        );
      }
    }

    let caseNumber: number | null = null;
    try {
      if (rule.action === "warn") {
        caseNumber = (
          await this.moderation.warn({
            targetId: message.authorId,
            moderatorId: this.botUserId,
            auditActorId: SYSTEM_ACTOR,
            reason,
            evidence,
            source: "automod",
          })
        ).moderationCase.caseNumber;
      } else if (rule.action === "timeout") {
        caseNumber = (
          await this.moderation.timeout({
            targetId: message.authorId,
            moderatorId: this.botUserId,
            auditActorId: SYSTEM_ACTOR,
            reason,
            durationSeconds: rule.timeoutSeconds ?? config.automod.timeoutSeconds,
            evidence,
            source: "automod",
          })
        ).caseNumber;
      } else if (rule.action === "kick") {
        caseNumber = (
          await this.moderation.kick({
            targetId: message.authorId,
            moderatorId: this.botUserId,
            auditActorId: SYSTEM_ACTOR,
            reason,
            evidence,
            source: "automod",
          })
        ).caseNumber;
      }
    } catch (error) {
      this.logger.error({ err: error, ruleId: rule.id, authorId: message.authorId }, "automod action failed");
    }

    if (rule.action === "log_only" || caseNumber === null) {
      await writeAuditLog(this.db, {
        actorId: SYSTEM_ACTOR,
        actorType: "system",
        action: "automod.triggered",
        targetType: "user",
        targetId: message.authorId,
        result: caseNumber === null && rule.action !== "log_only" ? "failure" : "success",
        metadata: {
          ruleId: rule.id,
          ruleType: rule.type,
          action: rule.action,
          channelId: message.channelId,
          violations: violations.map((violation) => violation.code),
        },
      });
    }

    return { ruleType: rule.type, action: rule.action, caseNumber, deleted };
  }
}
