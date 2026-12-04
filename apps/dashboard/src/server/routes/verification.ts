import { z } from "zod";
import { TURNSTILE_VERIFICATION_ACTION, VERIFY_COOKIE_NAME } from "@guardian/config";
import { SlidingWindowRateLimiter } from "@guardian/shared";
import { assertSameOrigin, enforceRateLimit, readCookie } from "../request.js";
import {
  clearCookie,
  clientIp,
  handle,
  json,
  redirect,
  readJson,
  withCookies,
  type RouteDeps,
} from "../http.js";

/**
 * The public verification endpoints. They are reachable without a dashboard
 * session because the member being verified is not staff.
 *
 * The link token is accepted only once, by `GET /api/verify/open`, which
 * exchanges it for the HttpOnly `mg_verify` cookie and redirects to a URL
 * without the token. Every later step reads the cookie, so a third-party page
 * that only knows (or guesses) a verification URL cannot submit a CAPTCHA on
 * the member's behalf.
 */

export const verificationRateLimiters = {
  start: new SlidingWindowRateLimiter(5 * 60_000, 10),
  captcha: new SlidingWindowRateLimiter(5 * 60_000, 15),
  session: new SlidingWindowRateLimiter(60_000, 60),
};

function verificationToken(request: Request): string | null {
  const token = readCookie(request.headers.get("cookie"), VERIFY_COOKIE_NAME);
  return token && token.length >= 16 ? token : null;
}

function limiterKey(request: Request, deps: RouteDeps): string {
  return clientIp(request, deps) ?? "unknown";
}

/** `GET /api/verify/session` — the step the member is on. */
export function handleVerificationSession(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    enforceRateLimit(verificationRateLimiters.session, limiterKey(request, deps));
    const token = verificationToken(request);
    if (!token) return json({ state: "missing" });
    try {
      const { session } = await deps.services.verification.getSession(token);
      if (session.expiresAt.getTime() <= Date.now()) return json({ state: "expired" });
      switch (session.status) {
        case "pending":
          return json({ state: "identity", expiresAt: session.expiresAt });
        case "oauth_completed":
          // `cdata` binds the widget to this session; it is an identifier, not a secret.
          return json({
            state: "captcha",
            expiresAt: session.expiresAt,
            attemptsLeft: Math.max(0, session.maxAttempts - session.attempts),
            cdata: session.id,
            action: TURNSTILE_VERIFICATION_ACTION,
          });
        case "completed":
          return json({ state: "completed" });
        case "revoked":
        case "expired":
          return json({ state: "closed" });
        default:
          return json({ state: "closed" });
      }
    } catch {
      // An unknown token is reported exactly like a missing one.
      return json({ state: "missing" });
    }
  });
}

const openQuerySchema = z.object({ token: z.string().min(16).max(512) });

/**
 * `GET /api/verify/open?token=...` — the link from the direct message.
 * Stores the token in an HttpOnly cookie and redirects to the token-free page.
 */
export function handleVerificationOpen(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { services } = deps;
    enforceRateLimit(verificationRateLimiters.session, limiterKey(request, deps));
    const parsed = openQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!parsed.success) return redirect("/verify?error=invalid_link");
    const { token } = parsed.data;
    try {
      await services.verification.getSession(token);
    } catch {
      return redirect("/verify?error=invalid_link");
    }
    const secure = services.config.isProduction;
    const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
    return withCookies(redirect("/verify"), [cookie]);
  });
}

/** `POST /api/verify/start` — begins the Discord identity step. */
export function handleVerificationStart(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { services } = deps;
    assertSameOrigin(request, services.config.appUrl);
    enforceRateLimit(verificationRateLimiters.start, limiterKey(request, deps));
    const token = verificationToken(request);
    if (!token)
      return json(
        { error: { code: "UNAUTHORIZED", message: "Open the verification link from your direct messages" } },
        { status: 401 },
      );
    const { session } = await services.verification.getSession(token);
    const { authorizationUrl } = await services.auth.beginMemberVerification({
      token,
      verificationSessionId: session.id,
      ipAddress: clientIp(request, deps),
    });
    return json({ authorizationUrl });
  });
}

const captchaSchema = z.object({ turnstileToken: z.string().min(10).max(4096) });

/** `POST /api/verify/captcha` — `{ turnstileToken }` */
export function handleVerificationCaptcha(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { services } = deps;
    assertSameOrigin(request, services.config.appUrl);
    enforceRateLimit(verificationRateLimiters.captcha, limiterKey(request, deps));
    const token = verificationToken(request);
    if (!token)
      return json(
        { error: { code: "UNAUTHORIZED", message: "Open the verification link from your direct messages" } },
        { status: 401 },
      );
    const body = await readJson(request, captchaSchema);
    const result = await services.verification.submitCaptcha({
      token,
      turnstileToken: body.turnstileToken,
      remoteIp: clientIp(request, deps),
      userAgent: request.headers.get("user-agent"),
    });
    const secure = services.config.isProduction;
    // The link is single-use once the CAPTCHA step has run.
    const cookies = result.ok ? [clearCookie(VERIFY_COOKIE_NAME, secure)] : [];
    return withCookies(json(result, { status: result.ok ? 200 : 400 }), cookies);
  });
}
