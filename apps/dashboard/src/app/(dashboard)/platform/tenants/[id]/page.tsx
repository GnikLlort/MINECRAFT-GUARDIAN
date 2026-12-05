import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { and, count, eq, isNotNull, isNull } from "drizzle-orm";
import {
  getTenantById,
  listTenantAuditLogs,
  listTenantMembers,
  listPlans,
  minecraftServers,
  notificationRoutes,
  runWithPlatformScope,
  runWithTenant,
} from "@guardian/database";
import { PlatformTenantActions } from "@/components/PlatformTenantActions";
import { Badge, Card, Stat } from "@/components/ui";
import { requirePageSession } from "@/server/page";
import { FEATURES, FEATURE_KEYS } from "@guardian/permissions";
import { getOnboardingStatus } from "@/server/onboarding-status";

export const dynamic = "force-dynamic";

export default async function PlatformTenantPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { session, services } = await requirePageSession(`/platform/tenants/${id}`, { requireTenant: false });
  if (!session.isOwner) redirect("/servers");
  const db = services.database.db;
  const tenantRow = await getTenantById(services.authDatabase.db, id);
  if (!tenantRow) notFound();
  const data = await runWithPlatformScope(() =>
    runWithTenant(
      {
        tenantId: id,
        guildId: tenantRow.guildId,
        actor: {
          id: session.user.discordId,
          sessionId: session.session.id,
          type: "platform",
          purpose: "platform",
        },
      },
      async () => {
        const [
          tenant,
          members,
          audit,
          plans,
          servers,
          notificationRoutesConfigured,
          enabledMinecraftServers,
        ] = await Promise.all([
          services.entitlements.resolve(id),
          listTenantMembers(db, id),
          listTenantAuditLogs(db, id, { page: 1, pageSize: 20 }),
          listPlans(db, { includeArchived: false }),
          services.entitlements.countMinecraftServers(id),
          db
            .select({ value: count() })
            .from(notificationRoutes)
            .where(
              and(
                eq(notificationRoutes.tenantId, id),
                eq(notificationRoutes.enabled, true),
                isNotNull(notificationRoutes.channelId),
              ),
            ),
          db
            .select({ value: count() })
            .from(minecraftServers)
            .where(
              and(
                eq(minecraftServers.tenantId, id),
                eq(minecraftServers.enabled, true),
                isNull(minecraftServers.deletedAt),
              ),
            ),
        ]);
        const onboarding = getOnboardingStatus({
          botInstalled: tenantRow?.botInstalled ?? false,
          guildId: tenantRow?.guildId ?? null,
          guildName: tenantRow?.name ?? null,
          configuredNotificationRoutes: notificationRoutesConfigured[0]?.value ?? 0,
          enabledMinecraftServers: enabledMinecraftServers[0]?.value ?? 0,
          subscriptionPlan: tenant.plan?.name ?? null,
          subscriptionStatus: tenant.subscription?.status ?? null,
        });
        return { tenant, members, audit, plans, servers, onboarding };
      },
    ),
  );
  const { tenant, members, audit, plans, servers, onboarding } = data;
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

      <Card
        title="Onboarding progress"
        actions={
          <Badge tone={onboarding.complete ? "success" : "warning"}>
            {onboarding.percentage}% · {onboarding.complete ? "Complete" : "Incomplete"}
          </Badge>
        }
      >
        <div
          className="h-2 overflow-hidden rounded-full bg-slate-800"
          role="progressbar"
          aria-label="Onboarding completion"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={onboarding.percentage}
        >
          <div className="h-full rounded-full bg-sky-500" style={{ width: `${onboarding.percentage}%` }} />
        </div>
        <p className="mt-2 text-xs text-slate-500">
          {onboarding.completed} of {onboarding.total} requirements are present. Checks use saved database
          configuration; they do not guarantee live Discord delivery or Minecraft server health.
        </p>
        <ul className="mt-4 space-y-3">
          {onboarding.requirements.map((requirement) => (
            <li
              key={requirement.key}
              className="flex items-start gap-3 rounded-lg border border-slate-800 px-3 py-2"
            >
              <Badge tone={requirement.complete ? "success" : "warning"}>
                {requirement.complete ? "Completed" : "Incomplete"}
              </Badge>
              <div>
                <p className="text-sm font-medium text-slate-200">{requirement.label}</p>
                <p className="text-xs text-slate-400">{requirement.detail}</p>
              </div>
            </li>
          ))}
        </ul>
        {onboarding.outstanding.length > 0 && (
          <div className="mt-4 rounded-lg border border-amber-900/70 bg-amber-950/20 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-amber-200">
              Outstanding requirements
            </p>
            <ul className="mt-2 list-inside list-disc text-sm text-amber-100">
              {onboarding.outstanding.map((requirement) => (
                <li key={requirement.key}>{requirement.label}</li>
              ))}
            </ul>
          </div>
        )}
      </Card>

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

      <PlatformTenantActions
        tenantId={id}
        tenantName={tenantRow?.name ?? tenantRow?.guildId ?? id}
        status={tenant.tenantStatus}
        plans={plans.map((plan) => ({ id: plan.id, name: plan.name }))}
        features={FEATURE_KEYS.map((key) => ({
          key,
          label: FEATURES[key].label,
          limited: FEATURES[key].limit,
        }))}
      />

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
                    <span className="ml-2 text-xs text-slate-400">
                      {!entry?.enabled ? "disabled" : (entry.limitValue ?? "∞")}
                    </span>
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
