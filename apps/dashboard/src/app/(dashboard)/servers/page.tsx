import Link from "next/link";
import { runWithTenant } from "@guardian/database";
import { requirePageSession } from "@/server/page";
import { Badge } from "@/components/ui";

export const dynamic = "force-dynamic";

const INSTALL_MESSAGES: Record<string, string> = {
  cancelled: "The install was cancelled. Nothing was changed.",
  not_installed: "Guardian is not in that server yet. Start the install again and choose the server.",
  failed: "The install could not be completed. Please try again.",
  discord_error: "Discord returned an error during the install.",
  csrf: "That request expired. Please try again.",
};

export default async function ServersPage({ searchParams }: { searchParams: Promise<{ install?: string }> }) {
  const { session, services } = await requirePageSession("/servers", { requireTenant: false });
  const params = await searchParams;
  const message = params.install ? (INSTALL_MESSAGES[params.install] ?? INSTALL_MESSAGES.failed) : undefined;
  const rows = await Promise.all(
    session.tenants.map(async (entry) => {
      const resolved = await runWithTenant(
        {
          tenantId: entry.tenant.id,
          guildId: entry.tenant.guildId,
          actor: {
            id: session.user.discordId,
            sessionId: session.session.id,
            type: "discord",
            purpose: "user",
          },
        },
        () => services.entitlements.resolve(entry.tenant.id),
      ).catch(() => null);
      return { ...entry, plan: resolved?.plan?.name ?? "No plan", entitlements: resolved };
    }),
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-100">Your Discord servers</h1>
          <p className="text-sm text-slate-400">
            Pick a server to open its dashboard. Only servers Guardian is installed in appear here.
          </p>
        </div>
        <a
          href="/api/install/start"
          className="rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500"
        >
          Add Guardian to Discord
        </a>
      </div>

      {message && (
        <p className="rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
          {message}
        </p>
      )}

      {rows.length === 0 ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center">
          <h2 className="text-lg font-medium text-slate-100">No servers yet</h2>
          <p className="mx-auto mt-2 max-w-lg text-sm text-slate-400">
            Add Guardian to a Discord server you manage. The server owner and the person who installs it get
            access; everyone else is invited from the dashboard.
          </p>
          <a
            href="/api/install/start"
            className="mt-4 inline-block rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-500"
          >
            Add to Discord
          </a>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-slate-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-900/80 text-slate-400">
              <tr>
                <th className="px-4 py-3">Server</th>
                <th className="px-4 py-3">Your role</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Plan</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 bg-slate-950/40">
              {rows.map(({ tenant, role, plan }) => (
                <tr key={tenant.id}>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      {tenant.iconUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={tenant.iconUrl} alt="" className="h-8 w-8 rounded-full" />
                      ) : (
                        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-800 text-xs text-slate-400">
                          {(tenant.name ?? "?").slice(0, 2)}
                        </span>
                      )}
                      <div>
                        <p className="font-medium text-slate-100">{tenant.name ?? tenant.guildId}</p>
                        <p className="text-xs text-slate-500">{tenant.guildId}</p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-300">{role ?? "—"}</td>
                  <td className="px-4 py-3">
                    {tenant.status === "suspended" ? (
                      <Badge tone="danger">Suspended</Badge>
                    ) : tenant.botInstalled ? (
                      <Badge tone="success">Bot installed</Badge>
                    ) : (
                      <Badge tone="warning">Bot missing</Badge>
                    )}
                    {!tenant.onboardingCompletedAt && tenant.status === "active" && (
                      <span className="ml-2 text-xs text-slate-400">Setup incomplete</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-slate-300">{plan}</td>
                  <td className="px-4 py-3 text-right">
                    <form action="/api/tenants/select" method="post" className="inline">
                      <input type="hidden" name="csrf" value={session.session.csrfToken} />
                      <input type="hidden" name="tenant" value={tenant.id} />
                      {!tenant.onboardingCompletedAt && (
                        <input type="hidden" name="next" value="/onboarding" />
                      )}
                      <button
                        type="submit"
                        className="rounded-lg border border-slate-700 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-800"
                      >
                        Open
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-xs text-slate-500">
        Need to remove Guardian from a server? Use Discord&apos;s Server Settings → Integrations. The server
        then shows as suspended until the bot is re-added.{" "}
        {session.isOwner && (
          <Link href="/platform" className="text-sky-400 hover:underline">
            Open the platform console
          </Link>
        )}
      </p>
    </div>
  );
}
