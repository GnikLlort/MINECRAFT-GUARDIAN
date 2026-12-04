import type { RiskSignal } from "@guardian/database";
import type { RiskPolicy } from "./config.js";

export type AccountAgeBucket = "lt_24h" | "d1_3" | "d3_7" | "d7_30" | "gt_30d";

export type RiskAction = "normal" | "additional_checks" | "restricted" | "quarantine" | "containment";

export interface AccountAge {
  ageHours: number;
  bucket: AccountAgeBucket;
}

export interface RiskInput {
  discordId: string;
  accountCreatedAt: Date;
  now: Date;
  username: string;
  hasCustomAvatar: boolean;
  /** Failed CAPTCHA attempts in the last 24 hours. */
  failedCaptchaAttempts: number;
  /** Verification sessions started in the last 24 hours. */
  verificationSessionsStarted: number;
  /** Leave events in the last 24 hours (join-and-leave cycles). */
  recentLeaves: number;
  /** The member joined while a join-flood warning was active. */
  joinedDuringJoinFlood: boolean;
  /** A raid incident is currently active. */
  activeRaid: boolean;
  /** Recent automod findings, for message-context assessments. */
  messageViolations?: { spam: number; invites: number; mentions: number };
}

export interface RiskAssessment {
  score: number;
  signals: RiskSignal[];
  action: RiskAction;
  policyVersion: string;
}

/** Classifies an account's age using the configured thresholds. */
export function accountAge(accountCreatedAt: Date, now: Date, policy: RiskPolicy): AccountAge {
  const ageHours = Math.max(0, (now.getTime() - accountCreatedAt.getTime()) / 3_600_000);
  const t = policy.accountAge;
  let bucket: AccountAgeBucket;
  if (ageHours < t.highRiskBelowHours) bucket = "lt_24h";
  else if (ageHours < t.elevatedRiskBelowHours) bucket = "d1_3";
  else if (ageHours < t.additionalChecksBelowHours) bucket = "d3_7";
  else if (ageHours < t.normalBelowHours) bucket = "d7_30";
  else bucket = "gt_30d";
  return { ageHours, bucket };
}

const BUCKET_LABEL: Record<AccountAgeBucket, string> = {
  lt_24h: "Account younger than the high-risk threshold",
  d1_3: "Account in the elevated-risk age band",
  d3_7: "Account in the additional-checks age band",
  d7_30: "Account in the normal-assessment age band",
  gt_30d: "Account older than the normal-assessment band",
};

/** Maps a score to the policy action. */
export function actionForScore(score: number, policy: RiskPolicy): RiskAction {
  if (score >= policy.containmentThreshold) return "containment";
  if (score >= policy.quarantineThreshold) return "quarantine";
  if (score >= policy.restrictedThreshold) return "restricted";
  if (score >= policy.additionalChecksThreshold) return "additional_checks";
  return "normal";
}

const SUSPICIOUS_USERNAME_PATTERNS: { pattern: RegExp; label: string }[] = [
  { pattern: /^[a-z]{1,4}\d{4,}$/i, label: "short letters followed by digits" },
  { pattern: /^\d{3,}[a-z]{1,4}$/i, label: "digits followed by short letters" },
  { pattern: /^[a-z0-9]{18,}$/i, label: "long random-looking string" },
  { pattern: /(?:nuke|raid|spam|scam|free.?nitro)/i, label: "contains a raid or scam keyword" },
];

export function suspiciousUsername(username: string): string | null {
  const trimmed = username.trim();
  for (const { pattern, label } of SUSPICIOUS_USERNAME_PATTERNS) {
    if (pattern.test(trimmed)) return label;
  }
  const digits = (trimmed.match(/\d/g) ?? []).length;
  if (trimmed.length >= 8 && digits / trimmed.length > 0.5) return "more than half digits";
  return null;
}

/**
 * Explainable risk scoring.
 *
 * Every contributing signal is recorded with its weight and a human-readable
 * detail, so a decision can be reviewed. The score is the sum of the weights,
 * capped at 100. Account age alone can never exceed the high-risk weight, and
 * no action in this engine bans a member.
 */
export function assessRisk(input: RiskInput, policy: RiskPolicy): RiskAssessment {
  const signals: RiskSignal[] = [];
  const add = (code: string, label: string, weight: number, detail?: string) => {
    if (weight <= 0) return;
    signals.push(detail === undefined ? { code, label, weight } : { code, label, weight, detail });
  };

  const age = accountAge(input.accountCreatedAt, input.now, policy);
  const ageWeight =
    age.bucket === "lt_24h"
      ? policy.accountAge.highWeight
      : age.bucket === "d1_3"
        ? policy.accountAge.elevatedWeight
        : age.bucket === "d3_7"
          ? policy.accountAge.additionalWeight
          : 0;
  add("account_age", BUCKET_LABEL[age.bucket], ageWeight, `${Math.round(age.ageHours)} hours old`);

  if (!input.hasCustomAvatar) add("default_avatar", "No custom avatar", policy.weights.defaultAvatar);
  const usernameReason = suspiciousUsername(input.username);
  if (usernameReason) add("suspicious_username", "Username looks automated", policy.weights.suspiciousUsername, usernameReason);

  const failed = Math.min(3, Math.max(0, input.failedCaptchaAttempts));
  add("failed_captcha", "Failed CAPTCHA attempts", failed * policy.weights.failedCaptcha, `${input.failedCaptchaAttempts} in 24h`);

  const extraSessions = Math.min(3, Math.max(0, input.verificationSessionsStarted - 1));
  add("repeated_sessions", "Repeated verification sessions", extraSessions * policy.weights.repeatedSessions, `${input.verificationSessionsStarted} in 24h`);

  const leaves = Math.min(3, Math.max(0, input.recentLeaves));
  add("join_leave", "Repeated join-and-leave behaviour", leaves * policy.weights.joinLeave, `${input.recentLeaves} leaves in 24h`);

  if (input.joinedDuringJoinFlood) add("rapid_join", "Joined during a join flood", policy.weights.rapidJoin);
  if (input.activeRaid) add("raid_active", "A raid incident is active", policy.weights.raidActive);

  if (input.messageViolations) {
    const spam = Math.min(3, input.messageViolations.spam);
    const invites = Math.min(3, input.messageViolations.invites);
    const mentions = Math.min(3, input.messageViolations.mentions);
    add("message_spam", "Recent spam violations", spam * policy.weights.messageSpam, `${input.messageViolations.spam} in 24h`);
    add("invite_spam", "Recent invite spam", invites * policy.weights.inviteSpam, `${input.messageViolations.invites} in 24h`);
    add("mention_spam", "Recent mention spam", mentions * policy.weights.mentionSpam, `${input.messageViolations.mentions} in 24h`);
  }

  const score = Math.min(100, signals.reduce((sum, signal) => sum + signal.weight, 0));
  return { score, signals, action: actionForScore(score, policy), policyVersion: policy.version };
}

export const RISK_ACTION_LABEL: Record<RiskAction, string> = {
  normal: "Normal verification",
  additional_checks: "Additional checks required",
  restricted: "Restricted access and staff review",
  quarantine: "Quarantine and security alert",
  containment: "High-risk containment and administrator review",
};
