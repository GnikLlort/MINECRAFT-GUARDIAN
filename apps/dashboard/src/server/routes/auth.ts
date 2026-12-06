import { z } from "zod";
import { CSRF_COOKIE_NAME, SESSION_COOKIE_NAME, VERIFY_COOKIE_NAME } from "@guardian/config";
import { findOAuthState } from "@guardian/database";
import { AppError, UnauthorizedError } from "@guardian/shared";
import { hashToken, sanitizeRedirectPath } from "../auth.js";
import {
  clearCookie,
  clientIp,
  csrfCookie,
  guard,
  handle,
  isResponse,
  json,
  readJson,
  redirect,
  sessionCookie,
  withCookies,
  type RouteDeps,
} from "../http.js";
import { authRateLimiters, enforceRateLimit, readCookie, readSessionCookie } from "../request.js";

function requestUrl(request: Request): URL {
  return new URL(request.url);
}

function rateLimitKey(request: Request, deps: RouteDeps): string {
  return clientIp(request, deps) ?? "unknown";
}

const LOGIN_ERRORS: Record<string, string> = {
  UNAUTHORIZED: "invalid_state",
  FORBIDDEN: "forbidden",
  VALIDATION: "invalid_request",
};

/** `GET /api/auth/login?next=/path` — redirects to Discord. */
export function handleLogin(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    enforceRateLimit(authRateLimiters.login, rateLimitKey(request, deps));
    const { authorizationUrl } = await deps.services.auth.beginLogin({
      redirectPath: requestUrl(request).searchParams.get("next"),
      ipAddress: clientIp(request, deps),
    });
    return redirect(authorizationUrl, {}, 302);
  });
}

/**
 * `GET /api/auth/callback?code=...&state=...`
 *
 * Discord has one redirect URI per application, so this endpoint serves both
 * the dashboard login and the member verification step. The purpose stored
 * with the state decides which one it is.
 */
export function handleCallback(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { services } = deps;
    enforceRateLimit(authRateLimiters.callback, rateLimitKey(request, deps));
    const url = requestUrl(request);
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const ipAddress = clientIp(request, deps);
    const userAgent = request.headers.get("user-agent");
    const secure = services.config.isProduction;

    // The purpose is read without consuming the state, so a state that
    // belongs to the other flow is still valid when its handler runs.
    const stateRow =
      state.length >= 16 ? await findOAuthState(services.authDatabase.db, hashToken(state)) : null;
    if (stateRow?.purpose === "verification") {
      const linkToken = readCookie(request.headers.get("cookie"), VERIFY_COOKIE_NAME);
      let result: { ok: boolean; code?: string };
      try {
        result = (await services.auth.completeMemberVerification({
          state,
          code,
          token: linkToken,
          ipAddress,
          userAgent,
          onIdentity: async (identity) => {
            const { session } = await services.verification.getSession(identity.token);
            if (session.id !== identity.verificationSessionId) {
              throw new UnauthorizedError("Invalid or expired verification state");
            }
            return services.verification.completeOAuth({
              token: identity.token,
              discordUserId: identity.discordUserId,
              ipAddress: identity.ipAddress,
              userAgent: identity.userAgent,
            });
          },
        })) as { ok: boolean; code?: string };
      } catch (error) {
        // The member is navigating in a browser: never answer with JSON here.
        services.logger.warn({ err: error }, "verification OAuth step failed");
        return redirect("/verify?error=invalid_state");
      }
      const query = result.ok ? "?step=captcha" : `?error=${encodeURIComponent(result.code ?? "failed")}`;
      // Re-issued so the page keeps working after the cookie's first hour.
      const cookie = `${VERIFY_COOKIE_NAME}=${encodeURIComponent(linkToken ?? "")}; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
      return withCookies(redirect(`/verify${query}`), [cookie]);
    }

    try {
      const login = await services.auth.completeLogin({ state, code, ipAddress, userAgent });
      const maxAge = Math.max(1, Math.floor((login.expiresAt.getTime() - Date.now()) / 1000));
      return withCookies(redirect(login.redirectPath), [
        sessionCookie(login.sessionToken, maxAge, secure),
        csrfCookie(login.csrfToken, maxAge, secure),
      ]);
    } catch (error) {
      const codeName = error instanceof AppError ? (LOGIN_ERRORS[error.code] ?? "failed") : "failed";
      if (!(error instanceof AppError) || !error.expose)
        services.logger.error({ err: error }, "login failed");
      return redirect(`/login?error=${codeName}`, { "set-cookie": clearCookie(SESSION_COOKIE_NAME, secure) });
    }
  });
}

/** `POST /api/auth/logout` — revokes the session and clears both cookies. */
export function handleLogout(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const guarded = await guard(request, deps, { mutation: true });
    if (isResponse(guarded)) return guarded;
    await deps.services.auth.logout(readSessionCookie(request));
    const secure = deps.services.config.isProduction;
    return withCookies(json({ ok: true }), [
      clearCookie(SESSION_COOKIE_NAME, secure),
      clearCookie(CSRF_COOKIE_NAME, secure),
    ]);
  });
}

const devLoginSchema = z.object({
  discordId: z.string().regex(/^\d{17,20}$/, "must be a Discord snowflake"),
});

/**
 * `POST /api/auth/dev-login` — development-only sign-in without Discord.
 * Exists so the dashboard can be run locally before a Discord application is
 * configured; it is refused unless `AUTH_DEV_BYPASS=true` outside production.
 */
export function handleDevLogin(request: Request, deps: RouteDeps): Promise<Response> {
  return handle(deps, async () => {
    const { services } = deps;
    enforceRateLimit(authRateLimiters.login, rateLimitKey(request, deps));
    const body = await readJson(request, devLoginSchema);
    const secure = services.config.isProduction;
    const login = await services.auth.devLogin({
      discordId: body.discordId,
      allow: services.config.authDevBypass && !services.config.isProduction,
      ipAddress: clientIp(request, deps),
      userAgent: request.headers.get("user-agent"),
    });
    const maxAge = Math.max(1, Math.floor((login.expiresAt.getTime() - Date.now()) / 1000));
    return withCookies(json({ ok: true, redirectPath: sanitizeRedirectPath(login.redirectPath) }), [
      sessionCookie(login.sessionToken, maxAge, secure),
      csrfCookie(login.csrfToken, maxAge, secure),
    ]);
  });
}
