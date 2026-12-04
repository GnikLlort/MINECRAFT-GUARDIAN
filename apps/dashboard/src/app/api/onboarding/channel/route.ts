import { z } from "zod";
import { writeTenantAuditLog } from "@guardian/database";
import { AppError } from "@guardian/shared";
import { guard, isResponse, json, readJson } from "@/server/http";
import { withServices } from "@/server/route";

const schema = z.object({
  channelId: z.string().regex(/^\d{17,20}$/),
  /** Fill every notification category that has no destination yet. */
  applyToUnconfigured: z.boolean().default(true),
});

/**
 * POST /api/onboarding/channel
 *
 * Reuses an existing channel as the notification destination. Nothing is
 * created or renamed here; channel creation stays behind the explicit,
 * preview-then-confirm flow of /setup.
 */
export async function POST(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { mutation: true, ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    if (!guarded.tenant) return json({ error: { code: "TENANT_REQUIRED" } }, { status: 409 });
    const body = await readJson(request, schema);

    const channel = await deps.services.discord.getChannel(body.channelId);
    if (!channel || channel.guildId !== guarded.tenant.guildId) {
      throw new AppError("VALIDATION", "That channel does not belong to this server", { expose: true });
    }
    if (channel.type !== 0 && channel.type !== 5) {
      throw new AppError("VALIDATION", "Choose a text channel", { expose: true });
    }
    const routes = await deps.services.dispatcher.routes();
    const targets = body.applyToUnconfigured ? routes.filter((route) => !route.channelId) : [];
    for (const route of targets) {
      await deps.services.dispatcher.set(
        route.category,
        { channelId: body.channelId, enabled: true },
        guarded.user.discordId,
        { ipAddress: null },
      );
    }
    await writeTenantAuditLog(deps.services.database.db, {
      tenantId: guarded.tenant.id,
      actorId: guarded.user.discordId,
      actorType: "discord_user",
      action: "tenant.onboarding_channel_selected",
      targetType: "channel",
      targetId: body.channelId,
      result: "success",
      metadata: { routesUpdated: targets.length },
    });
    return json({ ok: true, routesUpdated: targets.length });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
