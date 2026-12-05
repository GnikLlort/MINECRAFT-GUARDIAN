import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTenantById, listTenantAuditLogs, listTenantMembers, listPlans } from "@guardian/database";
import { PlatformTenantActions } from "@/components/PlatformTenantActions";
import { Badge, Card, Stat } from "@/components/ui";
import { requirePageSession } from "@/server/page";
import { FEATURES, FEATURE_KEYS } from "@guardian/permissions";

export const dynamic = "force-dynamic";

export default async function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { session, services } = await requirePageSession(`/platform/tenants/${id}`, { requireTenant: false });
  if (!session.isOwner) redirect("/servers");
  const db = services.database.db;
  const tenant = await services.entitlements.resolve(id).catch(() => null);
  if (!tenant) notFound();
  const [members, audit, plans] = await Promise.all([
    listTenantMembers(db, id),
    listTenantAuditLogs(db, id, { page: 1, pageSize: 20 }),
    listPlans(db, { includeArchived: false }),
  ]);
  const servers = await services.entitlements.countMinecraftServers(id);
  const tenantRow = await getTenantById(db, id);
  const overrides = Object.entries(tenant.entitlements).filter(([, entry]) => entry.source === "override");

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <Link href="/platform" className="text-sm text-sky-400 hover:underline">
            ← Platform
          </Link>
          <h1 className="mt-1 text-xl font-semibold text-slate-100">
            {tenantRow?.name ?? tenantRow?.guildId ?? "Server"}
          </h1>
          <p className="text-sm text-slate-400">{id}</p>
        </div>
        <Badge tone={tenant.tenantStatus === "suspended" ? "danger" : "success"}>{tenant.tenantStatus}</Badge>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Plan" value={tenant.plan?.name ?? "No plan"} />
        <Stat
          label="Minecraft servers"
          value={servers}
          hint={`Limit ${tenant.entitlements["minecraft.servers"].limitValue ?? "unlimited"}`}
        />
        <Stat label="Members with a role" value={members.length} />
      </div>

      <Card title="Monitoring">
        <dl className="grid gap-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="text-slate-500">Status</dt>
            <dd className="text-slate-200">{tenant.tenantStatus}</dd>
          </div>
          <div>
            <dt className="text-slate-500">Plan</dt>
            <dd className="text-slate-200">
              {tenant.plan?.name ?? "No plan"}{" "}
              <span className="text-xs text-slate-500">({tenant.plan?.code ?? "—"})</span>
            </dd>
          </div>
          <div>
            <dt className="text-slate-500">Discord server</dt>
            <dd className="text-slate-200">
              {tenantRow?.name ?? "—"}{" "}
              <span className="text-xs text-slate-500">{tenantRow?.guildId ?? id}</span>
            </dd>
          </div>
        </dl>

      </Card>

      <PlatformTenantActions tenantId={id} tenantName={tenantRow?.name ?? tenantRow?.guildId ?? id} status={tenant.tenantStatus}
        plans={plans.map((plan) => ({ id: plan.id, name: plan.name }))}
        features={FEATURE_KEYS.map((key) => ({ key, label: FEATURES[key].label, limited: FEATURES[key].limit }))} />

      <Card title="Entitlements">
        <div className="grid gap-2 sm:grid-cols-2">
          {FEATURE_KEYS.map((key) => {
            const definition = FEATURES[key];
            const entry = tenant.entitlements[key];
            return (
              <div
                key={key}
                className="flex items-center justify-between rounded-lg border border-slate-800 px-3 py-2 text-sm"
              >
                <span className="text-slate-300">{definition.label}</span>
                <span>
                  <Badge tone={entry?.enabled ? "success" : "neutral"}>{entry?.enabled ? "On" : "Off"}</Badge>
                  {definition.limit && (
                    <span className="ml-2 text-xs text-slate-400">{!entry?.enabled ? "disabled" : entry.limitValue ?? "∞"}</span>
                  )}
                  <span className="ml-2 text-xs text-slate-500">{entry?.source}</span>
                </span>
              </div>
            );
          })}
        </div>
        {overrides.length > 0 && (
          <p className="mt-3 text-xs text-slate-400">{overrides.length} per-server override(s) applied.</p>
        )}
      </Card>

      <Card title="Recent tenant audit">
        <ul className="space-y-2 text-sm">
          {audit.items.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2"
            >
              <span className="text-slate-300">{entry.action}</span>
              <span className="text-xs text-slate-500">
                {entry.actorId} · {entry.createdAt.toISOString()}
              </span>
            </li>
          ))}
          {audit.items.length === 0 && <li className="text-slate-500">No tenant audit entries yet.</li>}
        </ul>
      </Card>
    </div>
  );
}
