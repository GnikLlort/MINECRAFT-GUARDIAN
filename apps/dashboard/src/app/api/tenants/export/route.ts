import { and, eq, isNull } from "drizzle-orm";
import {
  listTenantAuditLogs,
  listTenantMembers,
  minecraftServers,
  tenantSettings,
} from "@guardian/database";
import { guard, isResponse } from "@/server/http";
import { withServices } from "@/server/route";

/**
 * GET /api/tenants/export — a tenant owner's data export (JSON download).
 * Bot tokens, integration secrets and platform data are never included.
 */
export async function GET(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { ownerOnly: true });
    if (isResponse(guarded)) return guarded;
    const tenant = guarded.tenant;
    if (!tenant) return new Response("Select a server first", { status: 409 });
    const db = deps.services.database.db;
    const [members, settings, servers, audit] = await Promise.all([
      listTenantMembers(db, tenant.id),
      db.select({ key: tenantSettings.key, value: tenantSettings.value }).from(tenantSettings).where(eq(tenantSettings.tenantId, tenant.id)),
      db
        .select({
          id: minecraftServers.id,
          name: minecraftServers.name,
          address: minecraftServers.address,
          port: minecraftServers.port,
          enabled: minecraftServers.enabled,
        })
        .from(minecraftServers)
        .where(and(eq(minecraftServers.tenantId, tenant.id), isNull(minecraftServers.deletedAt))),
      listTenantAuditLogs(db, tenant.id, { page: 1, pageSize: 100 }),
    ]);
    const payload = {
      exportedAt: new Date().toISOString(),
      formatVersion: 1,
      tenant: {
        id: tenant.id,
        guildId: tenant.guildId,
        name: tenant.name,
        status: tenant.status,
        createdAt: tenant.createdAt,
        onboardingCompletedAt: tenant.onboardingCompletedAt,
      },
      members: members.map((member) => ({
        discordId: member.discordId,
        role: member.role,
        source: member.source,
        createdAt: member.createdAt,
      })),
      settings,
      minecraftServers: servers,
      audit: audit.items,
    };
    return new Response(JSON.stringify(payload, null, 2), {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="guardian-${tenant.guildId}-export.json"`,
        "cache-control": "no-store",
      },
    });
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
