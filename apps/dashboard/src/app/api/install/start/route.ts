import { INSTALL_COOKIE_NAME } from "@guardian/config";
import { clientIp, guard, isResponse, json, redirect, serializeCookie } from "@/server/http";
import { authRateLimiters, enforceRateLimit } from "@/server/request";
import { withServices } from "@/server/route";

/**
 * GET /api/install/start[?guild_id=...]
 *
 * Starts the public "Add to Discord" flow for a signed-in user. Discord's own
 * consent screen requires Manage Server, so the install is tied to an account
 * that can legitimately add the bot. The state is also kept in an HttpOnly
 * cookie so the callback must return to the browser that started the flow.
 */
export async function GET(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    enforceRateLimit(authRateLimiters.callback, clientIp(request, deps) ?? guarded.user.discordId);
    const guildId = new URL(request.url).searchParams.get("guild_id");
    if (guildId !== null && !/^\d{17,20}$/.test(guildId)) {
      return json({ error: { code: "VALIDATION", message: "Invalid server id" } }, { status: 400 });
    }
    const { stateHash, authorizationUrl } = await deps.services.install.begin({
      discordUserId: guarded.user.discordId,
      guildId,
    });
    return redirect(authorizationUrl, {
      "set-cookie": serializeCookie(INSTALL_COOKIE_NAME, stateHash, {
        maxAgeSeconds: 15 * 60,
        sameSite: "Lax",
        secure: deps.services.config.isProduction,
      }),
    });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
