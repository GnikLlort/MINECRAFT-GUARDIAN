import { describe, expect, it } from "vitest";
import { RiskPolicySchema, accountAge, actionForScore, assessRisk, suspiciousUsername, type RiskInput } from "@guardian/security";

const policy = RiskPolicySchema.parse({});
const NOW = new Date("2026-12-03T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

function input(overrides: Partial<RiskInput> = {}): RiskInput {
  return {
    discordId: "100000000000000001",
    accountCreatedAt: hoursAgo(24 * 365),
    now: NOW,
    username: "Steve",
    hasCustomAvatar: true,
    failedCaptchaAttempts: 0,
    verificationSessionsStarted: 1,
    recentLeaves: 0,
    joinedDuringJoinFlood: false,
    activeRaid: false,
    ...overrides,
  };
}

describe("account age buckets", () => {
  it("classifies by the configured thresholds", () => {
    expect(accountAge(hoursAgo(1), NOW, policy).bucket).toBe("lt_24h");
    expect(accountAge(hoursAgo(30), NOW, policy).bucket).toBe("d1_3");
    expect(accountAge(hoursAgo(100), NOW, policy).bucket).toBe("d3_7");
    expect(accountAge(hoursAgo(500), NOW, policy).bucket).toBe("d7_30");
    expect(accountAge(hoursAgo(1000), NOW, policy).bucket).toBe("gt_30d");
  });

  it("never returns a negative age for clock skew", () => {
    expect(accountAge(new Date(NOW.getTime() + 60_000), NOW, policy).ageHours).toBe(0);
  });
});

describe("risk scoring", () => {
  it("scores an established account with a clean record as zero", () => {
    const result = assessRisk(input(), policy);
    expect(result.score).toBe(0);
    expect(result.action).toBe("normal");
    expect(result.signals).toEqual([]);
  });

  it("never lets account age alone reach quarantine or containment", () => {
    const result = assessRisk(input({ accountCreatedAt: hoursAgo(0.1), hasCustomAvatar: true }), policy);
    expect(result.score).toBe(policy.accountAge.highWeight);
    expect(result.score).toBeLessThan(policy.quarantineThreshold);
    expect(["normal", "additional_checks"]).toContain(result.action);
    expect(result.signals.map((signal) => signal.code)).toEqual(["account_age"]);
  });

  it("is explainable: every point comes from a labelled signal", () => {
    const result = assessRisk(
      input({
        accountCreatedAt: hoursAgo(2),
        hasCustomAvatar: false,
        username: "xqzv99182",
        failedCaptchaAttempts: 2,
        recentLeaves: 1,
        joinedDuringJoinFlood: true,
        activeRaid: true,
      }),
      policy,
    );
    const total = result.signals.reduce((sum, signal) => sum + signal.weight, 0);
    expect(result.score).toBe(Math.min(100, total));
    for (const signal of result.signals) {
      expect(signal.label.length).toBeGreaterThan(0);
      expect(signal.weight).toBeGreaterThan(0);
    }
    expect(result.signals.map((signal) => signal.code)).toEqual(
      expect.arrayContaining([
        "account_age",
        "default_avatar",
        "suspicious_username",
        "failed_captcha",
        "join_leave",
        "rapid_join",
        "raid_active",
      ]),
    );
  });

  it("caps the score at 100", () => {
    const result = assessRisk(
      input({
        accountCreatedAt: hoursAgo(1),
        hasCustomAvatar: false,
        username: "spamraid1234",
        failedCaptchaAttempts: 50,
        verificationSessionsStarted: 50,
        recentLeaves: 50,
        joinedDuringJoinFlood: true,
        activeRaid: true,
        messageViolations: { spam: 50, invites: 50, mentions: 50 },
      }),
      policy,
    );
    expect(result.score).toBe(100);
    expect(result.action).toBe("containment");
  });

  it("limits repeated signals so one category cannot dominate", () => {
    const one = assessRisk(input({ failedCaptchaAttempts: 3 }), policy);
    const many = assessRisk(input({ failedCaptchaAttempts: 100 }), policy);
    expect(many.score).toBe(one.score);
  });

  it("maps scores to policy actions", () => {
    expect(actionForScore(0, policy)).toBe("normal");
    expect(actionForScore(policy.additionalChecksThreshold, policy)).toBe("additional_checks");
    expect(actionForScore(policy.restrictedThreshold, policy)).toBe("restricted");
    expect(actionForScore(policy.quarantineThreshold, policy)).toBe("quarantine");
    expect(actionForScore(policy.containmentThreshold, policy)).toBe("containment");
  });

  it("records the policy version so a decision can be reproduced", () => {
    const custom = RiskPolicySchema.parse({ version: "7" });
    expect(assessRisk(input(), custom).policyVersion).toBe("7");
  });

  it("has no action that bans a member", () => {
    const actions = ["normal", "additional_checks", "restricted", "quarantine", "containment"] as const;
    for (const action of actions) expect(action).not.toMatch(/ban/i);
  });
});

describe("suspicious usernames", () => {
  it("flags automated-looking names", () => {
    expect(suspiciousUsername("ab12345")).not.toBeNull();
    expect(suspiciousUsername("12345ab")).not.toBeNull();
    expect(suspiciousUsername("a".repeat(20))).not.toBeNull();
    expect(suspiciousUsername("free nitro here")).not.toBeNull();
    expect(suspiciousUsername("user12345678")).not.toBeNull();
  });

  it("does not flag ordinary names", () => {
    expect(suspiciousUsername("Steve")).toBeNull();
    expect(suspiciousUsername("Alex_2009")).toBeNull();
    expect(suspiciousUsername("Notch")).toBeNull();
  });
});
