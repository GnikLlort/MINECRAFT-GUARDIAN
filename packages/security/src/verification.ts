import { TURNSTILE_VERIFICATION_ACTION } from "@guardian/config";
import {
  countFailedAttemptsSince,
  countMemberLeavesSince,
  countSessionsStartedSince,
  createQuarantine,
  createVerificationAttempt,
  createVerificationSession,
  expireVerificationSessions,
  getActiveQuarantine,
  getActiveRaidIncident,
  getMemberVerification,
  getVerificationSessionByTokenHash,
  incrementSessionAttempts,
  insertRiskAssessment,
  insertSecurityEvent,
  releaseQuarantine as releaseQuarantineRow,
  updateMemberVerification,
  updateVerificationAttempt,
  updateVerificationSession,
  upsertDiscordUser,
  upsertMemberVerification,
  writeAuditLog,
  type Database,
  type MemberVerificationRow,
  type SettingsRepository,
  type VerificationSessionRow,
} from "@guardian/database";
import { EMBED_COLORS, buildEmbed, type NotificationDispatcher } from "@guardian/notifications";
import { isOwner } from "@guardian/permissions";
import {
  ForbiddenError,
  HOUR_MS,
  MINUTE_MS,
  NotFoundError,
  generateToken,
  hashToken,
  newId,
  type DiscordGateway,
  type DiscordMessagePayload,
  type Logger,
} from "@guardian/shared";
import { SecurityConfigService, type VerificationConfig } from "./config.js";
import { RISK_ACTION_LABEL, assessRisk, type RiskAction, type RiskInput } from "./risk.js";
import { TurnstileUnavailableError, verifyTurnstile, type TurnstileFailureReason } from "./turnstile.js";

export interface MemberJoinInput {
  discordId: string;
  username: string;
  globalName?: string | null;
  avatarUrl?: string | null;
  hasCustomAvatar: boolean;
  accountCreatedAt: Date;
  joinedAt: Date;
  isBot?: boolean;
  /** Set by the bot when the join happened inside a join-flood window. */
  joinedDuringJoinFlood?: boolean;
}

export type MemberJoinOutcome =
  | { outcome: "disabled"; verificationUrl: null }
  | { outcome: "bot"; verificationUrl: null }
  | { outcome: "restored"; verificationUrl: null }
  | { outcome: "quarantined"; verificationUrl: null }
  | { outcome: "staff_review"; verificationUrl: null }
  | { outcome: "rate_limited"; verificationUrl: null }
  | {
      outcome: "verification_required";
      verificationUrl: string;
      dmDelivered: boolean;
      fallbackChannelId: string | null;
      riskScore: number;
      riskAction: RiskAction;
    };

export type SubmitFailureCode =
  | "invalid_link"
  | "expired"
  | "closed"
  | "identity_required"
  | "too_many_attempts"
  | "replayed"
  | "captcha_failed"
  | "unavailable";

export type SubmitResult =
  | { ok: true; status: "verified"; riskScore: number }
  | { ok: true; status: "staff_review" | "quarantined"; riskScore: number; reason: string }
  | { ok: false; code: SubmitFailureCode; reason?: TurnstileFailureReason | null; attemptsLeft?: number };

export interface VerificationServiceOptions {
  db: Database;
  discord: DiscordGateway;
  settings: SettingsRepository;
  /** Resolves the destination of every security notification. */
  dispatcher: NotificationDispatcher;
  logger: Logger;
  ownerDiscordId: string;
  /**
   * Resolves the owner of the active tenant. Defaults to the configured
   * platform owner for legacy single-server installations; the bot, dashboard
   * and worker pass `AuthorizationService.isTenantOwner` so immunity follows
   * the server, not the deployment.
   */
  isOwner?: (discordId: string) => Promise<boolean>;
  /** Public origin of the dashboard, for example `https://guardian.example.com`. */
  publicBaseUrl: string;
  turnstileSecretKey: string;
  /** Hostname Turnstile must report, for example `guardian.example.com`. */
  expectedHostname: string;
  fetchImpl?: typeof fetch;
  /** Injected in tests. */
  now?: () => Date;
}

/** Maps every staff alert kind to its notification category. */
const SECURITY_ALERT_CATEGORIES: Record<string, string> = {
  "security.quarantine": "security.suspicious_account",
  "verification.review": "security.suspicious_account",
  "verification.additional_checks": "security.suspicious_account",
  "verification.captcha_failed": "security.captcha",
  "verification.bot_joined": "security.bot_detection",
  "verification.link": "security.verification_link",
};

const MAX_SESSIONS_PER_HOUR = 3;
const SIGNAL_WINDOW_MS = 24 * HOUR_MS;

function riskSeverity(score: number): "low" | "medium" | "high" | "critical" {
  if (score >= 90) return "critical";
  if (score >= 70) return "high";
  if (score >= 50) return "medium";
  return "low";
}

/**
 * Member verification: join handling, identity-bound verification links,
 * server-side Turnstile validation, explainable risk assessment and staff
 * review.
 *
 * Security properties:
 *   - A verification link is bound to one Discord account. Completing OAuth2
 *     with any other account fails the identity check.
 *   - CAPTCHA tokens are validated server-side, bound to the hostname, the
 *     action and the session (`cdata`), and cannot be replayed.
 *   - When Cloudflare is unreachable the member stays restricted; no
 *     verification is granted on a network error.
 *   - No path in this service bans a member or grants access based only on
 *     account age.
 */
export class VerificationService {
  private readonly config: SecurityConfigService;
  private readonly now: () => Date;

  constructor(private readonly options: VerificationServiceOptions) {
    this.config = new SecurityConfigService(options.settings, options.db);
    this.now = options.now ?? (() => new Date());
  }

  get configService(): SecurityConfigService {
    return this.config;
  }

  private async guildId(): Promise<string> {
    const guild = await this.options.db.query.guildConfig.findFirst();
    if (!guild) throw new NotFoundError("Guild is not configured; run the bootstrap first");
    return guild.guildId;
  }

  private async collectSignals(input: {
    discordId: string;
    accountCreatedAt: Date;
    username: string;
    hasCustomAvatar: boolean;
    joinedDuringJoinFlood?: boolean;
    messageViolations?: RiskInput["messageViolations"];
  }): Promise<RiskInput> {
    const now = this.now();
    const since = new Date(now.getTime() - SIGNAL_WINDOW_MS);
    const [failedCaptchaAttempts, sessionsStarted, recentLeaves, activeRaid] = await Promise.all([
      countFailedAttemptsSince(this.options.db, input.discordId, since),
      countSessionsStartedSince(this.options.db, input.discordId, since),
      countMemberLeavesSince(this.options.db, input.discordId, since),
      getActiveRaidIncident(this.options.db),
    ]);
    return {
      discordId: input.discordId,
      accountCreatedAt: input.accountCreatedAt,
      now,
      username: input.username,
      hasCustomAvatar: input.hasCustomAvatar,
      failedCaptchaAttempts,
      verificationSessionsStarted: sessionsStarted,
      recentLeaves,
      joinedDuringJoinFlood: input.joinedDuringJoinFlood ?? false,
      activeRaid: activeRaid !== null,
      messageViolations: input.messageViolations,
    };
  }

  /**
   * Sends a staff alert through the notification router. `fallbackChannelId`
   * is the legacy setting; a route configured in the dashboard takes
   * precedence over it.
   */
  private async alertStaff(
    kind: string,
    dedupeKey: string,
    fallbackChannelId: string | null,
    payload: DiscordMessagePayload,
  ): Promise<void> {
    const category = SECURITY_ALERT_CATEGORIES[kind];
    if (!category) {
      // Never send an alert that has no category: it could not be switched
      // off or routed by the owner.
      this.options.logger.error({ kind }, "staff alert has no notification category");
      return;
    }
    await this.options.dispatcher
      .dispatch({ category, kind, dedupeKey, fallbackChannelId, payload })
      .catch((error: unknown) => this.options.logger.error({ err: error, kind }, "staff alert failed"));
  }

  /** Called by the bot for every `guildMemberAdd`. */
  async handleMemberJoin(input: MemberJoinInput): Promise<MemberJoinOutcome> {
    const { db, discord, logger } = this.options;
    const cfg = await this.config.get("verification");
    const policy = await this.config.get("risk");
    const quarantineCfg = await this.config.get("quarantine");
    const now = this.now();
    const guildId = await this.guildId();

    await upsertDiscordUser(db, {
      discordId: input.discordId,
      username: input.username,
      globalName: input.globalName ?? null,
      avatarUrl: input.avatarUrl ?? null,
      isBot: input.isBot ?? false,
    });

    if (input.isBot) {
      await this.alertStaff("verification.bot_joined", `bot:${input.discordId}`, cfg.staffAlertChannelId, {
        embeds: [
          buildEmbed({
            title: "Bot account joined",
            color: EMBED_COLORS.info,
            fields: [
              { name: "Account", value: `<@${input.discordId}>`, inline: true },
              { name: "Username", value: input.username.slice(0, 100), inline: true },
            ],
          }),
        ],
      });
      return { outcome: "bot", verificationUrl: null };
    }
    if (!cfg.enabled) {
      await upsertMemberVerification(db, {
        guildId,
        discordId: input.discordId,
        joinedAt: input.joinedAt,
        accountCreatedAt: input.accountCreatedAt,
        accountAgeHours: Math.max(
          0,
          Math.round((now.getTime() - input.accountCreatedAt.getTime()) / HOUR_MS),
        ),
        initialRiskScore: 0,
        status: "verified",
      });
      return { outcome: "disabled", verificationUrl: null };
    }

    const previous = await getMemberVerification(db, input.discordId);
    const riskInput = await this.collectSignals(input);
    const risk = assessRisk(riskInput, policy);
    const accountAgeHours = Math.max(
      0,
      Math.round((now.getTime() - input.accountCreatedAt.getTime()) / HOUR_MS),
    );

    await insertRiskAssessment(db, {
      discordId: input.discordId,
      context: "join",
      score: risk.score,
      signals: risk.signals,
      action: risk.action,
      policyVersion: risk.policyVersion,
    });
    await insertSecurityEvent(db, {
      guildId,
      type: "member.join",
      severity: riskSeverity(risk.score),
      discordId: input.discordId,
      description: `Member joined with risk score ${risk.score} (${RISK_ACTION_LABEL[risk.action]})`,
      metadata: { riskScore: risk.score, riskAction: risk.action, accountAgeHours, signals: risk.signals },
    });

    const base = {
      guildId,
      discordId: input.discordId,
      joinedAt: input.joinedAt,
      accountCreatedAt: input.accountCreatedAt,
      accountAgeHours,
      initialRiskScore: risk.score,
    };

    // 1. A member who was verified before rejoins without repeating the flow.
    if (previous?.status === "verified" && cfg.restoreVerifiedOnRejoin) {
      await upsertMemberVerification(db, { ...base, status: "verified" });
      await updateMemberVerification(db, input.discordId, {
        finalRiskScore: risk.score,
        riskAction: risk.action,
        verifiedAt: now,
        verificationMethod: "rejoin_restore",
        decisionReason: "Previously verified member rejoined",
        verifiedRoleGranted: cfg.verifiedRoleId !== null,
      });
      if (cfg.verifiedRoleId) {
        await discord.addMemberRole(input.discordId, cfg.verifiedRoleId, "Guardian: restored verified role");
      }
      return { outcome: "restored", verificationUrl: null };
    }

    // 2. High risk: quarantine and alert. The member is not banned.
    if (risk.action === "quarantine" || risk.action === "containment") {
      await upsertMemberVerification(db, { ...base, status: "quarantined" });
      await updateMemberVerification(db, input.discordId, {
        finalRiskScore: risk.score,
        riskAction: risk.action,
        decisionReason: `Risk score ${risk.score} at join`,
      });
      await this.applyQuarantine({
        discordId: input.discordId,
        reason: `Automatic quarantine: risk score ${risk.score} at join`,
        actorId: "system:verification",
        roleId: quarantineCfg.roleId,
        expiresAt:
          quarantineCfg.autoReleaseMinutes > 0
            ? new Date(now.getTime() + quarantineCfg.autoReleaseMinutes * MINUTE_MS)
            : null,
      });
      await this.alertStaff(
        "security.quarantine",
        `quarantine:${input.discordId}:${now.toISOString().slice(0, 13)}`,
        cfg.staffAlertChannelId ?? quarantineCfg.notifyChannelId,
        {
          embeds: [
            buildEmbed({
              title: "Member quarantined on join",
              color: EMBED_COLORS.danger,
              fields: [
                { name: "Member", value: `<@${input.discordId}>`, inline: true },
                { name: "Risk score", value: String(risk.score), inline: true },
                { name: "Action", value: RISK_ACTION_LABEL[risk.action], inline: true },
                { name: "Signals", value: this.formatSignals(risk.signals) },
              ],
            }),
          ],
        },
      );
      return { outcome: "quarantined", verificationUrl: null };
    }

    // 3. Restricted: hold for staff review. No verification link is issued.
    if (risk.action === "restricted") {
      await upsertMemberVerification(db, { ...base, status: "staff_review" });
      await updateMemberVerification(db, input.discordId, {
        finalRiskScore: risk.score,
        riskAction: risk.action,
        decisionReason: `Risk score ${risk.score} at join`,
      });
      if (cfg.newMemberRoleId) {
        await discord.addMemberRole(input.discordId, cfg.newMemberRoleId, "Guardian: new member");
      }
      await this.alertStaff(
        "verification.review",
        `review:${input.discordId}:${now.toISOString().slice(0, 13)}`,
        cfg.staffAlertChannelId,
        {
          embeds: [
            buildEmbed({
              title: "Member held for staff review",
              color: EMBED_COLORS.warning,
              fields: [
                { name: "Member", value: `<@${input.discordId}>`, inline: true },
                { name: "Risk score", value: String(risk.score), inline: true },
                { name: "Signals", value: this.formatSignals(risk.signals) },
              ],
            }),
          ],
        },
      );
      return { outcome: "staff_review", verificationUrl: null };
    }

    // 4. Normal flow: restrict the member and issue a verification link.
    await upsertMemberVerification(db, { ...base, status: "pending" });
    if (cfg.newMemberRoleId) {
      await discord.addMemberRole(input.discordId, cfg.newMemberRoleId, "Guardian: new member");
    }

    const started = await countSessionsStartedSince(db, input.discordId, new Date(now.getTime() - HOUR_MS));
    if (started >= MAX_SESSIONS_PER_HOUR) {
      logger.warn({ discordId: input.discordId, started }, "verification session rate limit reached");
      return { outcome: "rate_limited", verificationUrl: null };
    }

    const verification = await getMemberVerification(db, input.discordId);
    if (!verification) throw new Error("member verification row missing after upsert");

    const token = generateToken(32);
    await createVerificationSession(db, {
      verificationId: verification.id,
      discordId: input.discordId,
      tokenHash: hashToken(token),
      maxAttempts: cfg.maxAttempts,
      expiresAt: new Date(now.getTime() + cfg.sessionTtlMinutes * MINUTE_MS),
    });

    const verificationUrl = `${this.options.publicBaseUrl.replace(/\/$/, "")}/verify/${token}`;
    let dmDelivered = false;
    if (cfg.dmOnJoin) {
      dmDelivered = await this.sendVerificationDm(input.discordId, verificationUrl, cfg);
    }
    if (!dmDelivered && cfg.fallbackChannelId) {
      await this.alertStaff(
        "verification.link",
        `verifylink:${input.discordId}:${now.toISOString().slice(0, 13)}`,
        cfg.fallbackChannelId,
        {
          content: `<@${input.discordId}> your verification link (valid for ${Math.round(cfg.sessionTtlMinutes / 60)} hours): ${verificationUrl}`,
          allowedMentions: { users: [input.discordId] },
        },
      );
    }

    if (risk.action === "additional_checks") {
      await this.alertStaff(
        "verification.additional_checks",
        `additional:${input.discordId}:${now.toISOString().slice(0, 13)}`,
        cfg.staffAlertChannelId,
        {
          embeds: [
            buildEmbed({
              title: "Member requires additional checks",
              color: EMBED_COLORS.info,
              fields: [
                { name: "Member", value: `<@${input.discordId}>`, inline: true },
                { name: "Risk score", value: String(risk.score), inline: true },
                { name: "Signals", value: this.formatSignals(risk.signals) },
              ],
            }),
          ],
        },
      );
    }

    return {
      outcome: "verification_required",
      verificationUrl,
      dmDelivered,
      fallbackChannelId: cfg.fallbackChannelId,
      riskScore: risk.score,
      riskAction: risk.action,
    };
  }

  private formatSignals(signals: { label: string; weight: number; detail?: string }[]): string {
    if (signals.length === 0) return "None";
    return signals
      .map((signal) => `• ${signal.label} (+${signal.weight})${signal.detail ? ` — ${signal.detail}` : ""}`)
      .join("\n")
      .slice(0, 1024);
  }

  private async sendVerificationDm(
    discordId: string,
    url: string,
    cfg: VerificationConfig,
  ): Promise<boolean> {
    try {
      const messageId = await this.options.discord.sendDirectMessage(discordId, {
        embeds: [
          buildEmbed({
            title: "Verify your account",
            description: `Welcome! Please verify your account to gain access to the server.\n\n[Click here to verify](${url})\n\nThis link is personal and expires in ${Math.round(cfg.sessionTtlMinutes / 60)} hours.`,
            color: EMBED_COLORS.info,
          }),
        ],
      });
      return messageId !== null;
    } catch (error) {
      this.options.logger.warn({ err: error, discordId }, "verification DM failed");
      return false;
    }
  }

  /** Looks up a session by its secret link token. */
  async getSession(token: string): Promise<{
    session: VerificationSessionRow;
    verification: MemberVerificationRow;
    cfg: VerificationConfig;
  }> {
    const session = await getVerificationSessionByTokenHash(this.options.db, hashToken(token));
    if (!session) throw new NotFoundError("Verification link is invalid");
    const verification = await getMemberVerification(this.options.db, session.discordId);
    if (!verification) throw new NotFoundError("Verification record not found");
    return { session, verification, cfg: await this.config.get("verification") };
  }

  /**
   * Records that the holder of the link proved their Discord identity through
   * OAuth2. The OAuth user ID must equal the session's Discord ID.
   */
  async completeOAuth(input: {
    token: string;
    discordUserId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<
    { ok: true } | { ok: false; code: "invalid_link" | "expired" | "closed" | "identity_mismatch" }
  > {
    const { db } = this.options;
    const session = await getVerificationSessionByTokenHash(db, hashToken(input.token));
    if (!session) return { ok: false, code: "invalid_link" };
    const now = this.now();
    if (session.expiresAt.getTime() <= now.getTime()) {
      await updateVerificationSession(db, session.id, { status: "expired" });
      return { ok: false, code: "expired" };
    }
    if (session.status !== "pending" && session.status !== "oauth_completed")
      return { ok: false, code: "closed" };

    if (session.discordId !== input.discordUserId) {
      await insertSecurityEvent(db, {
        guildId: await this.guildId(),
        type: "verification.identity_mismatch",
        severity: "high",
        discordId: session.discordId,
        actorId: input.discordUserId,
        description: "A verification link was opened by a different Discord account",
        metadata: { sessionId: session.id },
      });
      await updateVerificationSession(db, session.id, { status: "revoked" });
      return { ok: false, code: "identity_mismatch" };
    }

    await updateVerificationSession(db, session.id, {
      status: "oauth_completed",
      oauthCompletedAt: now,
      ipAddress: input.ipAddress ?? session.ipAddress,
      userAgent: input.userAgent ?? session.userAgent,
    });
    return { ok: true };
  }

  /** Validates the CAPTCHA and decides the outcome. */
  async submitCaptcha(input: {
    token: string;
    turnstileToken: string;
    remoteIp?: string | null;
    userAgent?: string | null;
  }): Promise<SubmitResult> {
    const { db, logger } = this.options;
    const session = await getVerificationSessionByTokenHash(db, hashToken(input.token));
    if (!session) return { ok: false, code: "invalid_link" };
    const now = this.now();

    if (session.expiresAt.getTime() <= now.getTime()) {
      await updateVerificationSession(db, session.id, { status: "expired" });
      return { ok: false, code: "expired" };
    }
    if (session.status === "completed" || session.status === "revoked" || session.status === "expired") {
      return { ok: false, code: "closed" };
    }
    if (session.status !== "oauth_completed") return { ok: false, code: "identity_required" };
    if (session.attempts >= session.maxAttempts) {
      await updateVerificationSession(db, session.id, { status: "revoked" });
      return { ok: false, code: "too_many_attempts" };
    }

    const verification = await getMemberVerification(db, session.discordId);
    if (!verification) return { ok: false, code: "invalid_link" };

    const guildId = await this.guildId();
    const attemptNumber = session.attempts + 1;
    const attempt = await createVerificationAttempt(db, {
      sessionId: session.id,
      discordId: session.discordId,
      attemptNumber,
      turnstileTokenHash: hashToken(input.turnstileToken),
      idempotencyKey: newId(),
    });
    if (!attempt) {
      await insertSecurityEvent(db, {
        guildId,
        type: "verification.token_replay",
        severity: "high",
        discordId: session.discordId,
        description: "A CAPTCHA token was submitted twice",
        metadata: { sessionId: session.id },
      });
      return { ok: false, code: "replayed" };
    }
    await incrementSessionAttempts(db, session.id);

    let result;
    try {
      result = await verifyTurnstile(
        {
          token: input.turnstileToken,
          idempotencyKey: attempt.idempotencyKey,
          expectedHostname: this.options.expectedHostname,
          expectedAction: TURNSTILE_VERIFICATION_ACTION,
          expectedCdata: session.id,
          remoteIp: input.remoteIp ?? null,
          now,
        },
        { secretKey: this.options.turnstileSecretKey, fetchImpl: this.options.fetchImpl },
      );
    } catch (error) {
      if (!(error instanceof TurnstileUnavailableError)) throw error;
      // Cloudflare is unreachable: the member stays restricted.
      await updateVerificationAttempt(db, attempt.id, { outcome: "unavailable", turnstileSuccess: false });
      await insertSecurityEvent(db, {
        guildId,
        type: "verification.turnstile_unavailable",
        severity: "medium",
        discordId: session.discordId,
        description: "Turnstile validation was unavailable; the member remains restricted",
        metadata: { sessionId: session.id },
      });
      logger.error({ err: error, discordId: session.discordId }, "turnstile unavailable");
      return { ok: false, code: "unavailable" };
    }

    await updateVerificationAttempt(db, attempt.id, {
      turnstileSuccess: result.success,
      errorCodes: result.errorCodes,
      hostname: result.hostname,
      action: result.action,
      cdata: result.cdata,
      challengeTs: result.challengeTs,
      outcome: result.success ? "passed" : `failed:${result.reason ?? "invalid"}`,
    });

    if (!result.success) {
      const attemptsLeft = Math.max(0, session.maxAttempts - attemptNumber);
      await insertSecurityEvent(db, {
        guildId,
        type: "verification.captcha_failed",
        severity: attemptsLeft === 0 ? "medium" : "low",
        discordId: session.discordId,
        description: `CAPTCHA validation failed (${result.reason ?? "invalid"})`,
        metadata: {
          sessionId: session.id,
          reason: result.reason,
          errorCodes: result.errorCodes,
          attemptsLeft,
        },
      });
      if (attemptsLeft === 0) {
        await updateVerificationSession(db, session.id, { status: "revoked" });
        await updateMemberVerification(db, session.discordId, {
          status: "failed",
          decisionReason: "Verification attempt limit reached",
          finalRiskScore: verification.finalRiskScore,
        });
      }
      // One alert per failed attempt, keyed by the attempt number.
      const alertConfig = await this.config.get("verification");
      await this.alertStaff(
        "verification.captcha_failed",
        `captcha:${session.id}:${attemptNumber}`,
        alertConfig.staffAlertChannelId,
        {
          embeds: [
            buildEmbed({
              title: attemptsLeft === 0 ? "Verification attempts exhausted" : "CAPTCHA validation failed",
              color: attemptsLeft === 0 ? EMBED_COLORS.danger : EMBED_COLORS.warning,
              fields: [
                { name: "Member", value: `<@${session.discordId}>`, inline: true },
                { name: "Attempts left", value: String(attemptsLeft), inline: true },
                { name: "Reason", value: (result.reason ?? "invalid").slice(0, 200) },
              ],
            }),
          ],
        },
      );
      return { ok: false, code: "captcha_failed", reason: result.reason, attemptsLeft };
    }

    // CAPTCHA passed: make the final decision.
    const cfg = await this.config.get("verification");
    const policy = await this.config.get("risk");
    const quarantineCfg = await this.config.get("quarantine");
    const riskInput = await this.collectSignals({
      discordId: session.discordId,
      accountCreatedAt: verification.accountCreatedAt,
      username: "",
      hasCustomAvatar: true,
    });
    // The username/avatar signals were already evaluated at join; they are
    // re-evaluated here from the stored member record when available.
    const member = await this.options.discord.getMember(session.discordId);
    if (member) {
      riskInput.username = member.user.username;
      riskInput.hasCustomAvatar = member.user.avatarUrl !== null;
    }
    const risk = assessRisk(riskInput, policy);
    const ageHours = Math.max(0, (now.getTime() - verification.accountCreatedAt.getTime()) / HOUR_MS);

    await insertRiskAssessment(db, {
      discordId: session.discordId,
      context: "verification",
      score: risk.score,
      signals: risk.signals,
      action: risk.action,
      policyVersion: risk.policyVersion,
    });
    await updateVerificationAttempt(db, attempt.id, { riskScore: risk.score });
    await updateVerificationSession(db, session.id, { status: "completed", completedAt: now });

    if (ageHours < cfg.minAccountAgeHours) {
      await this.holdForReview(
        session.discordId,
        risk.score,
        risk.action,
        `Account age ${Math.round(ageHours)}h is below the configured minimum of ${cfg.minAccountAgeHours}h`,
      );
      return { ok: true, status: "staff_review", riskScore: risk.score, reason: "account_too_new" };
    }
    if (risk.action === "quarantine" || risk.action === "containment") {
      await updateMemberVerification(db, session.discordId, {
        status: "quarantined",
        finalRiskScore: risk.score,
        riskAction: risk.action,
        decisionReason: `Risk score ${risk.score} at verification`,
      });
      await this.applyQuarantine({
        discordId: session.discordId,
        reason: `Automatic quarantine: risk score ${risk.score} at verification`,
        actorId: "system:verification",
        roleId: quarantineCfg.roleId,
        expiresAt:
          quarantineCfg.autoReleaseMinutes > 0
            ? new Date(now.getTime() + quarantineCfg.autoReleaseMinutes * MINUTE_MS)
            : null,
      });
      await this.alertStaff(
        "security.quarantine",
        `quarantine:${session.discordId}:${session.id}`,
        cfg.staffAlertChannelId ?? quarantineCfg.notifyChannelId,
        {
          embeds: [
            buildEmbed({
              title: "Member quarantined after verification",
              color: EMBED_COLORS.danger,
              fields: [
                { name: "Member", value: `<@${session.discordId}>`, inline: true },
                { name: "Risk score", value: String(risk.score), inline: true },
                { name: "Signals", value: this.formatSignals(risk.signals) },
              ],
            }),
          ],
        },
      );
      return { ok: true, status: "quarantined", riskScore: risk.score, reason: "risk_threshold" };
    }
    if (risk.action === "restricted") {
      await this.holdForReview(
        session.discordId,
        risk.score,
        risk.action,
        `Risk score ${risk.score} at verification`,
      );
      return { ok: true, status: "staff_review", riskScore: risk.score, reason: "risk_threshold" };
    }

    await this.grantVerified(session.discordId, {
      method: "captcha",
      riskScore: risk.score,
      riskAction: risk.action,
      reason: "CAPTCHA and identity verified",
      cfg,
    });
    return { ok: true, status: "verified", riskScore: risk.score };
  }

  private async holdForReview(
    discordId: string,
    score: number,
    action: RiskAction,
    reason: string,
  ): Promise<void> {
    const cfg = await this.config.get("verification");
    await updateMemberVerification(this.options.db, discordId, {
      status: "staff_review",
      finalRiskScore: score,
      riskAction: action,
      decisionReason: reason,
    });
    await this.alertStaff(
      "verification.review",
      `review:${discordId}:${this.now().toISOString().slice(0, 13)}`,
      cfg.staffAlertChannelId,
      {
        embeds: [
          buildEmbed({
            title: "Member held for staff review",
            color: EMBED_COLORS.warning,
            description: reason,
            fields: [
              { name: "Member", value: `<@${discordId}>`, inline: true },
              { name: "Risk score", value: String(score), inline: true },
            ],
          }),
        ],
      },
    );
  }

  private async grantVerified(
    discordId: string,
    input: {
      method: string;
      riskScore: number;
      riskAction: RiskAction;
      reason: string;
      cfg: VerificationConfig;
      actorId?: string;
    },
  ): Promise<void> {
    const { db, discord } = this.options;
    const now = this.now();
    await updateMemberVerification(db, discordId, {
      status: "verified",
      finalRiskScore: input.riskScore,
      riskAction: input.riskAction,
      verifiedAt: now,
      verificationMethod: input.method,
      decisionReason: input.reason,
      verifiedRoleGranted: input.cfg.verifiedRoleId !== null,
      reviewedBy: input.actorId ?? null,
      reviewedAt: input.actorId ? now : null,
    });
    if (input.cfg.verifiedRoleId) {
      await discord.addMemberRole(discordId, input.cfg.verifiedRoleId, "Guardian: member verified");
    }
    if (input.cfg.newMemberRoleId) {
      await discord
        .removeMemberRole(discordId, input.cfg.newMemberRoleId, "Guardian: verification complete")
        .catch((error: unknown) => {
          this.options.logger.warn({ err: error, discordId }, "could not remove the new member role");
        });
    }
    await insertSecurityEvent(db, {
      guildId: await this.guildId(),
      type: "member.verified",
      severity: "low",
      discordId,
      actorId: input.actorId ?? null,
      description: `Member verified (${input.method})`,
      metadata: { riskScore: input.riskScore, method: input.method },
    });
  }

  /** Refuses to quarantine or deny the owner of this server. */
  private async assertNotOwner(discordId: string, action: string): Promise<void> {
    const check = this.options.isOwner ?? (async (id: string) => isOwner(id, this.options.ownerDiscordId));
    if (await check(discordId)) {
      throw new ForbiddenError(`The owner of this server cannot be ${action}`);
    }
  }

  private async applyQuarantine(input: {
    discordId: string;
    reason: string;
    actorId: string;
    roleId: string | null;
    expiresAt: Date | null;
  }): Promise<void> {
    await this.assertNotOwner(input.discordId, "quarantined");
    const record = await createQuarantine(this.options.db, {
      discordId: input.discordId,
      reason: input.reason,
      quarantinedBy: input.actorId,
      expiresAt: input.expiresAt,
    });
    if (record && input.roleId) {
      await this.options.discord.addMemberRole(
        input.discordId,
        input.roleId,
        `Guardian: ${input.reason}`.slice(0, 512),
      );
    }
    if (record) {
      await writeAuditLog(this.options.db, {
        actorId: input.actorId,
        actorType: input.actorId.startsWith("system:") ? "system" : "discord_user",
        action: "security.quarantine.applied",
        targetType: "user",
        targetId: input.discordId,
        result: "success",
        metadata: { reason: input.reason, expiresAt: input.expiresAt?.toISOString() ?? null },
      });
    }
  }

  /** Staff decision on a member held for review. */
  async review(input: {
    discordId: string;
    actorId: string;
    decision: "approve" | "deny" | "quarantine";
    reason: string;
    ipAddress?: string | null;
  }): Promise<MemberVerificationRow> {
    const { db } = this.options;
    const cfg = await this.config.get("verification");
    const quarantineCfg = await this.config.get("quarantine");
    const verification = await getMemberVerification(db, input.discordId);
    if (!verification) throw new NotFoundError("Member has no verification record");
    const now = this.now();
    const actor = {
      actorId: input.actorId,
      actorType: "discord_user" as const,
      ipAddress: input.ipAddress ?? null,
    };

    // Checked before any state is written, so a refused decision cannot leave
    // the owner's record in a denied or quarantined state.
    if (input.decision === "deny") await this.assertNotOwner(input.discordId, "denied verification");
    if (input.decision === "quarantine") await this.assertNotOwner(input.discordId, "quarantined");

    if (input.decision === "approve") {
      await this.grantVerified(input.discordId, {
        method: "staff_review",
        riskScore: verification.finalRiskScore ?? verification.initialRiskScore,
        riskAction: "normal",
        reason: input.reason,
        cfg,
        actorId: input.actorId,
      });
      await writeAuditLog(db, {
        ...actor,
        action: "verification.review.approved",
        targetType: "user",
        targetId: input.discordId,
        result: "success",
        metadata: { reason: input.reason },
      });
    } else if (input.decision === "deny") {
      await updateMemberVerification(db, input.discordId, {
        status: "failed",
        decisionReason: input.reason,
        reviewedBy: input.actorId,
        reviewedAt: now,
      });
      await writeAuditLog(db, {
        ...actor,
        action: "verification.review.denied",
        targetType: "user",
        targetId: input.discordId,
        result: "success",
        metadata: { reason: input.reason },
      });
    } else {
      await updateMemberVerification(db, input.discordId, {
        status: "quarantined",
        decisionReason: input.reason,
        reviewedBy: input.actorId,
        reviewedAt: now,
      });
      await this.applyQuarantine({
        discordId: input.discordId,
        reason: input.reason,
        actorId: input.actorId,
        roleId: quarantineCfg.roleId,
        expiresAt:
          quarantineCfg.autoReleaseMinutes > 0
            ? new Date(now.getTime() + quarantineCfg.autoReleaseMinutes * MINUTE_MS)
            : null,
      });
      await writeAuditLog(db, {
        ...actor,
        action: "verification.review.quarantined",
        targetType: "user",
        targetId: input.discordId,
        result: "success",
        metadata: { reason: input.reason },
      });
    }
    const updated = await getMemberVerification(db, input.discordId);
    if (!updated) throw new NotFoundError("Member has no verification record");
    return updated;
  }

  /** Releases the quarantine role and returns the member to review. */
  async releaseQuarantine(input: { discordId: string; actorId: string; reason: string }): Promise<boolean> {
    const { db, discord } = this.options;
    const quarantineCfg = await this.config.get("quarantine");
    const record = await getActiveQuarantine(db, input.discordId);
    if (!record) return false;
    if (quarantineCfg.roleId) {
      await discord.removeMemberRole(
        input.discordId,
        quarantineCfg.roleId,
        `Guardian: ${input.reason}`.slice(0, 512),
      );
    }
    await releaseQuarantineRow(db, record.id, { releasedBy: input.actorId, reason: input.reason });
    await updateMemberVerification(db, input.discordId, {
      status: "released",
      decisionReason: input.reason,
      reviewedBy: input.actorId,
      reviewedAt: this.now(),
    });
    await writeAuditLog(db, {
      actorId: input.actorId,
      actorType: "discord_user",
      action: "security.quarantine.released",
      targetType: "user",
      targetId: input.discordId,
      result: "success",
      metadata: { reason: input.reason, quarantineId: record.id },
    });
    return true;
  }

  /** Marks expired sessions. Called by the worker. */
  async expireSessions(): Promise<number> {
    return expireVerificationSessions(this.options.db, this.now());
  }
}
