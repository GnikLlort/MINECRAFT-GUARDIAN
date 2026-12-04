import { z } from "zod";

import { ValidationError } from "@guardian/shared";
import { writeAuditLog, type Database, type SettingsRepository } from "@guardian/database";

const SNOWFLAKE = /^\d{17,20}$/;

const snowflake = z.string().regex(SNOWFLAKE, "must be a Discord snowflake");
const snowflakeOrNull = z.union([snowflake, z.null()]).default(null);
const snowflakeList = z.array(snowflake).max(100).default([]);

/* -------------------------------------------------------------------------- */
/* Verification                                                                */
/* -------------------------------------------------------------------------- */

export const VerificationConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Role applied to every new member until verification succeeds. */
    newMemberRoleId: snowflakeOrNull,
    /** Role granted after successful verification. */
    verifiedRoleId: snowflakeOrNull,
    /** Channel that receives staff alerts about suspicious members. */
    staffAlertChannelId: snowflakeOrNull,
    /** Channel used to post a verification link when a member's DMs are closed. */
    fallbackChannelId: snowflakeOrNull,
    /** Lifetime of a verification link. */
    sessionTtlMinutes: z.number().int().min(5).max(10_080).default(1440),
    maxAttempts: z.number().int().min(1).max(20).default(5),
    /**
     * Members whose account is younger than this are held for staff review
     * instead of being verified automatically. 0 disables the hard minimum;
     * account age always remains a risk signal.
     */
    minAccountAgeHours: z.number().int().min(0).max(8760).default(0),
    /** Re-grant the verified role to a previously verified member who rejoins. */
    restoreVerifiedOnRejoin: z.boolean().default(true),
    dmOnJoin: z.boolean().default(true),
  })
  .prefault({});
export type VerificationConfig = z.infer<typeof VerificationConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Risk                                                                        */
/* -------------------------------------------------------------------------- */

export const RiskPolicySchema = z
  .object({
    version: z.string().min(1).max(32).default("1"),
    additionalChecksThreshold: z.number().int().min(1).max(100).default(30),
    restrictedThreshold: z.number().int().min(1).max(100).default(50),
    quarantineThreshold: z.number().int().min(1).max(100).default(70),
    containmentThreshold: z.number().int().min(1).max(100).default(90),
    accountAge: z
      .object({
        highRiskBelowHours: z.number().min(0).default(24),
        elevatedRiskBelowHours: z.number().min(0).default(72),
        additionalChecksBelowHours: z.number().min(0).default(168),
        normalBelowHours: z.number().min(0).default(720),
        highWeight: z.number().int().min(0).max(100).default(45),
        elevatedWeight: z.number().int().min(0).max(100).default(25),
        additionalWeight: z.number().int().min(0).max(100).default(10),
      })
      .prefault({}),
    weights: z
      .object({
        defaultAvatar: z.number().int().min(0).max(100).default(8),
        suspiciousUsername: z.number().int().min(0).max(100).default(10),
        failedCaptcha: z.number().int().min(0).max(100).default(12),
        repeatedSessions: z.number().int().min(0).max(100).default(8),
        joinLeave: z.number().int().min(0).max(100).default(20),
        rapidJoin: z.number().int().min(0).max(100).default(15),
        raidActive: z.number().int().min(0).max(100).default(25),
        messageSpam: z.number().int().min(0).max(100).default(10),
        inviteSpam: z.number().int().min(0).max(100).default(15),
        mentionSpam: z.number().int().min(0).max(100).default(10),
      })
      .prefault({}),
  })
  .prefault({});
export type RiskPolicy = z.infer<typeof RiskPolicySchema>;

/* -------------------------------------------------------------------------- */
/* Anti-raid                                                                   */
/* -------------------------------------------------------------------------- */

export const RaidConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    joinWarningCount: z.number().int().min(2).max(1000).default(5),
    joinWarningWindowSeconds: z.number().int().min(1).max(3600).default(10),
    joinLockdownCount: z.number().int().min(2).max(1000).default(10),
    joinLockdownWindowSeconds: z.number().int().min(1).max(3600).default(10),
    leaveWarningCount: z.number().int().min(2).max(1000).default(10),
    leaveWarningWindowSeconds: z.number().int().min(1).max(3600).default(30),
    banKickWarningCount: z.number().int().min(2).max(1000).default(5),
    banKickWindowSeconds: z.number().int().min(1).max(3600).default(30),
    /** Activate lockdown automatically when the lockdown threshold is reached. */
    autoLockdown: z.boolean().default(false),
    alertChannelId: snowflakeOrNull,
    /** Minimum gap between repeated alerts for the same detector. */
    alertCooldownSeconds: z.number().int().min(0).max(86400).default(300),
  })
  .prefault({});
export type RaidConfig = z.infer<typeof RaidConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Lockdown                                                                    */
/* -------------------------------------------------------------------------- */

export const LockdownConfigSchema = z
  .object({
    /** Deny channel access to members holding the New Member role. */
    restrictUnverified: z.boolean().default(true),
    /** Make managed channels read-only for everyone except exempt roles. */
    readOnlyForAll: z.boolean().default(false),
    /** Empty means every text and announcement channel. */
    managedChannelIds: snowflakeList,
    /** Staff roles that keep full access during a lockdown. */
    exemptRoleIds: snowflakeList,
    alertChannelId: snowflakeOrNull,
  })
  .prefault({});
export type LockdownConfig = z.infer<typeof LockdownConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Spam and links                                                              */
/* -------------------------------------------------------------------------- */

export const LinkPolicySchema = z
  .object({
    mode: z.enum(["off", "blocklist", "allowlist"]).default("blocklist"),
    domains: z.array(z.string().min(1).max(253)).max(2000).default([]),
    /** Built-in heuristics for IP-literal hosts, punycode and shorteners. */
    useBuiltInHeuristics: z.boolean().default(true),
  })
  .prefault({});
export type LinkPolicy = z.infer<typeof LinkPolicySchema>;

export const SpamConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    flood: z
      .object({
        maxMessages: z.number().int().min(2).max(100).default(6),
        windowSeconds: z.number().int().min(1).max(300).default(8),
      })
      .prefault({}),
    duplicates: z
      .object({
        maxRepeats: z.number().int().min(2).max(50).default(3),
        windowSeconds: z.number().int().min(1).max(600).default(30),
      })
      .prefault({}),
    caps: z
      .object({
        ratio: z.number().min(0.1).max(1).default(0.7),
        minLength: z.number().int().min(1).max(200).default(12),
      })
      .prefault({}),
    mentions: z
      .object({
        maxPerMessage: z.number().int().min(1).max(100).default(5),
        maxPerWindow: z.number().int().min(1).max(500).default(12),
        windowSeconds: z.number().int().min(1).max(600).default(30),
      })
      .prefault({}),
    blockInvites: z.boolean().default(true),
    links: LinkPolicySchema.prefault({}),
    bannedWords: z.array(z.string().min(1).max(100)).max(2000).default([]),
    scamPhrases: z
      .array(z.string().min(1).max(200))
      .max(500)
      .default([
        "free nitro",
        "free discord nitro",
        "nitro giveaway",
        "steam gift",
        "claim your gift",
        "click here to claim",
        "airdrop",
        "connect your wallet",
        "verify your account at",
      ]),
    blockedAttachmentExtensions: z
      .array(z.string().min(1).max(16))
      .max(200)
      .default(["exe", "bat", "cmd", "scr", "js", "vbs", "msi", "apk", "jar", "ps1"]),
    exemptRoleIds: snowflakeList,
    exemptChannelIds: snowflakeList,
  })
  .prefault({});
export type SpamConfig = z.infer<typeof SpamConfigSchema>;

/* -------------------------------------------------------------------------- */
/* Quarantine and retention                                                    */
/* -------------------------------------------------------------------------- */

export const QuarantineConfigSchema = z
  .object({
    roleId: snowflakeOrNull,
    /** 0 keeps members quarantined until staff release them. */
    autoReleaseMinutes: z.number().int().min(0).max(43_200).default(0),
    notifyChannelId: snowflakeOrNull,
  })
  .prefault({});
export type QuarantineConfig = z.infer<typeof QuarantineConfigSchema>;

export const SecurityRetentionSchema = z
  .object({
    securityEventsDays: z.number().int().min(1).max(3650).default(180),
    verificationAttemptsDays: z.number().int().min(1).max(3650).default(30),
    riskAssessmentsDays: z.number().int().min(1).max(3650).default(365),
  })
  .prefault({});
export type SecurityRetention = z.infer<typeof SecurityRetentionSchema>;

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

export const SECURITY_SETTINGS_KEYS = {
  verification: "security.verification",
  risk: "security.risk",
  raid: "security.raid",
  lockdown: "security.lockdown",
  spam: "security.spam",
  quarantine: "security.quarantine",
  retention: "security.retention",
} as const;

const SCHEMAS = {
  verification: VerificationConfigSchema,
  risk: RiskPolicySchema,
  raid: RaidConfigSchema,
  lockdown: LockdownConfigSchema,
  spam: SpamConfigSchema,
  quarantine: QuarantineConfigSchema,
  retention: SecurityRetentionSchema,
} as const;

export type SecuritySettingName = keyof typeof SCHEMAS;

/** Resolved settings, keyed by name. */
export interface SecuritySettings {
  verification: VerificationConfig;
  risk: RiskPolicy;
  raid: RaidConfig;
  lockdown: LockdownConfig;
  spam: SpamConfig;
  quarantine: QuarantineConfig;
  retention: SecurityRetention;
}

/** Returns the keys whose value differs between two plain objects. */
function changedKeys(before: unknown, after: unknown): string[] {
  if (typeof before !== "object" || before === null || typeof after !== "object" || after === null) {
    return JSON.stringify(before) === JSON.stringify(after) ? [] : ["(value)"];
  }
  const a = before as Record<string, unknown>;
  const b = after as Record<string, unknown>;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

/**
 * Reads and writes security configuration. Every write is validated with Zod
 * and recorded in the audit log with the names of the changed keys.
 */
export class SecurityConfigService {
  constructor(
    private readonly settings: SettingsRepository,
    private readonly db: Database,
  ) {}

  get<N extends SecuritySettingName>(name: N): Promise<SecuritySettings[N]> {
    const schema = SCHEMAS[name];
    return this.settings.get(SECURITY_SETTINGS_KEYS[name], schema, schema.parse(undefined)) as Promise<
      SecuritySettings[N]
    >;
  }

  async update(name: SecuritySettingName, value: unknown, actorId: string): Promise<SecuritySettings> {
    const schema = SCHEMAS[name];
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new ValidationError("Invalid security configuration", parsed.error.issues);
    }
    const before = (await this.get(name)) as Record<string, unknown>;
    const after = await this.settings.set(SECURITY_SETTINGS_KEYS[name], parsed.data, schema, actorId);
    await writeAuditLog(this.db, {
      actorId,
      actorType: "discord_user",
      action: "security.config.updated",
      targetType: "settings",
      targetId: SECURITY_SETTINGS_KEYS[name],
      result: "success",
      metadata: { changedKeys: changedKeys(before, after) },
    });
    return { ...(before as unknown as SecuritySettings), [name]: after } as SecuritySettings;
  }
}
