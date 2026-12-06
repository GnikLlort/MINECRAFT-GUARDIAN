import { redirect } from "next/navigation";
import { listAllAuditLogs, listTenants, runWithPlatformScope } from "@guardian/database";
import { Card } from "@/components/ui";
import { requirePageSession } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function PlatformAuditPage() {
  const { session, services } = await requirePageSession("/platform/audit", { requireTenant: false });
  if (!session.isOwner) redirect("/servers");
  const db = services.database.db;
  const [audit, tenants] = await runWithPlatformScope(() =>
    Promise.all([
      listAllAuditLogs(db, { page: 1, pageSize: 100 }),
      listTenants(db, { page: 1, pageSize: 100 }),
    ]),
  );
  const names = new Map(tenants.items.map((tenant) => [tenant.id, tenant.name ?? tenant.guildId]));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-100">Platform audit</h1>
        <p className="text-sm text-slate-400">
          Every audited action, including platform-owner changes across servers.
        </p>
      </div>
      <Card>
        <ul className="space-y-2 text-sm">
          {audit.items.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2"
            >
              <span className="text-slate-200">
                {entry.action}
                <span className="ml-2 text-xs text-slate-500">
                  {entry.tenantId ? (names.get(entry.tenantId) ?? entry.tenantId) : "platform"}
                </span>
              </span>
              <span className="text-xs text-slate-500">
                {entry.actorId} · {entry.createdAt.toISOString()}
              </span>
            </li>
          ))}
          {audit.items.length === 0 && <li className="text-slate-500">No audit entries yet.</li>}
        </ul>
      </Card>
    </div>
  );
}
