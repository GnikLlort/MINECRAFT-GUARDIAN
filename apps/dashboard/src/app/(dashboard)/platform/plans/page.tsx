import Link from "next/link";
import { redirect } from "next/navigation";
import { listPlans, runWithPlatformScope } from "@guardian/database";
import { FEATURES, FEATURE_KEYS } from "@guardian/permissions";
import { Card } from "@/components/ui";
import { requirePageSession } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function PlatformPlansPage() {
  const { session, services } = await requirePageSession("/platform/plans", { requireTenant: false });
  if (!session.isOwner) redirect("/servers");
  const plans = await runWithPlatformScope(() => listPlans(services.database.db, { includeArchived: true }));

  return (
    <div className="space-y-6">
      <div>
        <Link href="/platform" className="text-sm text-sky-400 hover:underline">
          ← Platform
        </Link>
        <h1 className="mt-1 text-xl font-semibold text-slate-100">Plans & entitlements</h1>
        <p className="text-sm text-slate-400">
          What each plan includes, for observation only. Prices are stored with the plan and are never used to
          authorize an action.
        </p>
      </div>

      <Card title="Feature matrix">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-slate-400">
              <tr>
                <th className="px-3 py-2">Feature</th>
                {plans.map((plan) => (
                  <th key={plan.code} className="px-3 py-2">
                    {plan.name}
                    <span className="ml-1 text-xs font-normal text-slate-500">{plan.code}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {FEATURE_KEYS.map((key) => (
                <tr key={key}>
                  <td className="px-3 py-2 text-slate-300">{FEATURES[key].label}</td>
                  {plans.map((plan) => {
                    const entry = plan.entitlements.find((item) => item.feature === key);
                    return (
                      <td key={plan.code} className="px-3 py-2">
                        {entry?.enabled ? (
                          <span className="text-emerald-400">
                            On
                            {FEATURES[key].limit && (
                              <span className="ml-1 text-xs text-slate-400">{entry.limitValue ?? "∞"}</span>
                            )}
                          </span>
                        ) : (
                          <span className="text-slate-500">Off</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-slate-400">
          Read-only monitoring. The catalogue is seeded and changed through SQL, never from the dashboard.
        </p>
      </Card>
    </div>
  );
}
