import { TenantPrivacyActions } from "@/components/TenantPrivacyActions";
import { Badge, Card, Stat } from "@/components/ui";
import { isTenantOwner, requirePageSession, withPageTenantScope } from "@/server/page";
import { FEATURES, FEATURE_KEYS } from "@guardian/permissions";

export const dynamic = "force-dynamic";

function formatLimit(limit: number | null): string {
  return limit === null ? "Unlimited" : String(limit);
}

export default async function SubscriptionPage() {
  const { session, services } = await requirePageSession("/settings/subscription");
  return withPageTenantScope(session, async () => {
    if (!session.tenant) return null;
    const resolved = await services.entitlements.resolve(session.tenant.id);
    const usedServers = await services.entitlements.countMinecraftServers(session.tenant.id);
    const owner = isTenantOwner(session);

    return (
      <div className="space-y-6">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Plan &amp; subscription</h1>
          <p className="text-sm text-slate-400">
            Plans and their limits are configured by the platform owner. This page never contains hardcoded
            prices.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <Stat
            label="Plan"
            value={resolved.plan?.name ?? "No plan"}
            hint={resolved.plan?.description ?? undefined}
          />
          <Stat
            label="Subscription status"
            value={resolved.subscription?.status ?? "None"}
            hint={
              resolved.subscription?.currentPeriodEnd
                ? `Renews ${resolved.subscription.currentPeriodEnd.toDateString()}`
                : "No billing period"
            }
          />
          <Stat
            label="Minecraft servers"
            value={`${usedServers} / ${formatLimit(resolved.entitlements["minecraft.servers"]?.limitValue ?? null)}`}
            hint="Enforced server-side on every create"
          />
        </div>

        <Card title="What your plan includes">
          <div className="overflow-hidden rounded-lg border border-slate-800">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-900/80 text-slate-400">
                <tr>
                  <th className="px-3 py-2">Feature</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2">Limit</th>
                  <th className="px-3 py-2">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800">
                {FEATURE_KEYS.map((key) => {
                  const definition = FEATURES[key];
                  const entry = resolved.entitlements[key];
                  return (
                    <tr key={key}>
                      <td className="px-3 py-2 text-slate-200">{definition.label}</td>
                      <td className="px-3 py-2">
                        <Badge tone={entry?.enabled ? "success" : "neutral"}>
                          {entry?.enabled ? "Included" : "Not included"}
                        </Badge>
                      </td>
                      <td className="px-3 py-2 text-slate-300">
                        {definition.limit ? formatLimit(entry?.limitValue ?? null) : "—"}
                      </td>
                      <td className="px-3 py-2 text-xs text-slate-500">{entry?.source ?? "default"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="Billing">
          <p className="text-sm text-slate-400">
            Billing is not connected to a payment provider in this deployment. The database already stores the
            provider customer and subscription references and the plan source, so a provider can be connected
            without changing the entitlement model. Contact the platform owner to change plans.
          </p>
          {session.isOwner && (
            <p className="mt-2 text-sm text-slate-400">
              As platform owner you can change this server&apos;s plan from the{" "}
              <a className="text-sky-400 hover:underline" href={`/platform/tenants/${session.tenant.id}`}>
                platform console
              </a>
              .
            </p>
          )}
        </Card>

        <Card title="Data &amp; privacy">
          {owner ? (
            <TenantPrivacyActions csrf={session.session.csrfToken} />
          ) : (
            <p className="text-sm text-slate-400">
              Only the server owner can export data or request deletion.
            </p>
          )}
        </Card>
      </div>
    );
  });
}
