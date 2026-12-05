import Link from "next/link";
import { redirect } from "next/navigation";
import { and, count, eq, isNotNull, isNull } from "drizzle-orm";
import {
  listTenants,
  minecraftServers,
  notificationRoutes,
  runWithPlatformScope,
  runWithTenant,
} from "@guardian/database";
import { Badge, Card, Stat } from "@/components/ui";
import { requirePageSession } from "@/server/page";
import { getOnboardingStatus } from "@/server/onboarding-status";

export const dynamic = "force-dynamic";

export default async function PlatformPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const rawPage = Number((await searchParams).page ?? 1);
  const page = Number.isSafeInteger(rawPage) && rawPage > 0 && rawPage <= 100000 ? rawPage : 1;
  const { session, services } = await requirePageSession("/platform", { requireTenant: false });
  if (!session.isOwner) redirect("/servers");
  const db = services.database.db;
  // The identity broker can enumerate only the tenant catalog. Tenant-owned
  // status details are then fetched under an owner-session-bound platform
  // assertion for each specific tenant.
  const catalogDb = services.authDatabase.db;
  const { items, total } = await listTenants(catalogDb, { page, pageSize: 50 });
  const rows = await Promise.all(
    items.map(async (tenant) =>
      runWithPlatformScope(() =>
        runWithTenant(
          {
            tenantId: tenant.id,
            guildId: tenant.guildId,
            actor: {
              id: session.user.discordId,
              sessionId: session.session.id,
              type: "platform",
              purpose: "platform",
            },
          },
          async () => {
            const [resolved, usage, routes] = await Promise.all([
              services.entitlements.resolve(tenant.id),
              db
                .select({ value: count() })
                .from(minecraftServers)
                .where(
                  and(
                    eq(minecraftServers.tenantId, tenant.id),
                    eq(minecraftServers.enabled, true),
                    isNull(minecraftServers.deletedAt),
                  ),
                ),
              db
                .select({ value: count() })
                .from(notificationRoutes)
                .where(
                  and(
                    eq(notificationRoutes.tenantId, tenant.id),
                    eq(notificationRoutes.enabled, true),
                    isNotNull(notificationRoutes.channelId),
                  ),
                ),
            ]);
            const onboarding = getOnboardingStatus({
              botInstalled: tenant.botInstalled,
              guildId: tenant.guildId,
              guildName: tenant.name,
              configuredNotificationRoutes: routes[0]?.value ?? 0,
              enabledMinecraftServers: usage[0]?.value ?? 0,
              subscriptionPlan: resolved.plan?.name ?? null,
              subscriptionStatus: resolved.subscription?.status ?? null,
            });
            return {
              tenant,
              plan: resolved.plan?.name ?? "No plan",
              servers: usage[0]?.value ?? 0,
              onboarding,
              suspended: tenant.status === "suspended",
            };
          },
        ),
      ),
    ),
  );
  const [activeResult, suspendedResult] = await Promise.all([
    listTenants(catalogDb, { status: "active", page: 1, pageSize: 1 }),
    listTenants(catalogDb, { status: "suspended", page: 1, pageSize: 1 }),
  ]);
  const active = activeResult.total;
  const suspended = suspendedResult.total;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-100">Platform console</h1>
        <p className="text-sm text-slate-400">
          Platform overview and tenant controls, available only to the configured platform owner.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Stat label="Servers" value={total} hint="All tenants, including suspended" />
        <Stat label="Active" value={active} />
        <Stat label="Suspended" value={suspended} />
      </div>

      <Card
        title="Servers"
        actions={
          <div className="flex gap-2 text-sm">
            <Link href="/platform/audit" className="text-sky-400 hover:underline">
              Audit log
            </Link>
            <Link href="/platform/plans" className="text-sky-400 hover:underline">
              Plan matrix
            </Link>
            <Link href="/api/platform/jobs" className="text-sky-400 hover:underline">
              Job health
            </Link>
          </div>
        }
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-slate-400">
              <tr>
                <th className="px-3 py-2">Server</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2">Plan</th>
                <th className="px-3 py-2">Minecraft</th>
                <th className="px-3 py-2">Onboarding</th>
                <th className="px-3 py-2">Created</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {rows.map(({ tenant, plan, servers, onboarding, suspended: isSuspended }) => (
                <tr key={tenant.id}>
                  <td className="px-3 py-2">
                    <p className="font-medium text-slate-100">{tenant.name ?? tenant.guildId}</p>
                    <p className="text-xs text-slate-500">{tenant.guildId}</p>
                  </td>
                  <td className="px-3 py-2">
                    {isSuspended ? (
                      <Badge tone="danger">Suspended</Badge>
                    ) : tenant.status === "active" ? (
                      <Badge tone="success">Active</Badge>
                    ) : (
                      <Badge>{tenant.status}</Badge>
                    )}
                    {!tenant.botInstalled && <Badge tone="warning">Bot missing</Badge>}
                  </td>
                  <td className="px-3 py-2 text-slate-300">{plan}</td>
                  <td className="px-3 py-2 text-slate-300">{servers}</td>
                  <td className="px-3 py-2 text-slate-400">
                    <div className="flex items-center gap-2">
                      <Badge tone={onboarding.complete ? "success" : "warning"}>
                        {onboarding.percentage}% · {onboarding.complete ? "Complete" : "Incomplete"}
                      </Badge>
                    </div>
                    {onboarding.outstanding.length > 0 ? (
                      <ul className="mt-1 space-y-0.5 text-xs text-amber-200">
                        {onboarding.outstanding.map((item) => (
                          <li key={item.key}>{item.label}</li>
                        ))}
                      </ul>
                    ) : (
                      <p className="mt-1 text-xs text-emerald-300">All setup requirements are present.</p>
                    )}
                  </td>
                  <td className="px-3 py-2 text-xs text-slate-500">
                    {tenant.createdAt.toISOString().slice(0, 10)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link href={`/platform/tenants/${tenant.id}`} className="text-sky-400 hover:underline">
                      Open
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex items-center gap-4 text-sm text-slate-400">
          {page > 1 && (
            <Link href={`/platform?page=${page - 1}`} className="text-sky-400 hover:underline">
              Previous
            </Link>
          )}
          <span>Page {page}</span>
          {page * 50 < total && (
            <Link href={`/platform?page=${page + 1}`} className="text-sky-400 hover:underline">
              Next
            </Link>
          )}
        </div>
      </Card>
    </div>
  );
}
