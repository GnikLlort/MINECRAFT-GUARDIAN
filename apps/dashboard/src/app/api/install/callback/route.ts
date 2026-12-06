import { INSTALL_COOKIE_NAME, TENANT_COOKIE_NAME } from "@guardian/config";
import { AppError } from "@guardian/shared";
import { guard, isResponse, redirect, serializeCookie } from "@/server/http";
import { readCookie } from "@/server/request";
import { withServices } from "@/server/route";

/**
 * GET /api/install/callback?code=...&state=...&guild_id=...
 *
 * Discord's bot authorisation redirect. The guild id in the query is untrusted:
 * the install service verifies it against the bot's own guild list before the
 * tenant is created or updated.
 */
export async function GET(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const { services } = deps;
    const url = new URL(request.url);
    const secure = services.config.isProduction;
    const error = url.searchParams.get("error");

    if (error) {
      // `access_denied` is the user pressing Cancel on Discord's screen.
      const reason = error === "access_denied" ? "cancelled" : "discord_error";
      return redirect(`/servers?install=${reason}`, {
        "set-cookie": serializeCookie(INSTALL_COOKIE_NAME, "", { maxAgeSeconds: 0, secure }),
      });
    }

    const guarded = await guard(request, deps, { tenantOptional: true });
    if (isResponse(guarded)) {
      return redirect(`/login?next=${encodeURIComponent("/servers")}`, {
        "set-cookie": serializeCookie(INSTALL_COOKIE_NAME, "", { maxAgeSeconds: 0, secure }),
      });
    }

    const state = url.searchParams.get("state") ?? "";
    const guildId = url.searchParams.get("guild_id") ?? "";
    const cookieStateHash = readCookie(request.headers.get("cookie"), INSTALL_COOKIE_NAME);
    try {
      const result = await services.install.complete({
        state,
        guildId,
        installerDiscordId: guarded.user.discordId,
        sessionId: guarded.session.id,
        cookieStateHash,
        ipAddress: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null,
        userAgent: request.headers.get("user-agent"),
      });
      const location = `/onboarding?installed=${result.created ? "new" : "existing"}${
        result.missingPermissions.length > 0
          ? `&missing=${encodeURIComponent(result.missingPermissions.join(","))}`
          : ""
      }`;
      return redirect(location, {
        "set-cookie": serializeCookie(TENANT_COOKIE_NAME, result.tenant.id, {
          maxAgeSeconds: 365 * 24 * 3600,
          sameSite: "Lax",
          secure,
        }),
      });
    } catch (caught) {
      const appError = caught instanceof AppError ? caught : null;
      if (!appError || !appError.expose) {
        services.logger.error({ err: caught }, "bot install failed");
      }
      const reason = appError?.code === "NOT_FOUND" ? "not_installed" : "failed";
      return redirect(`/servers?install=${reason}`, {
        "set-cookie": serializeCookie(INSTALL_COOKIE_NAME, "", { maxAgeSeconds: 0, secure }),
      });
    }
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
