import Link from "next/link";
import type { ReactNode } from "react";
import type { Permission } from "@guardian/permissions";
import { LogoutButton } from "@/components/LogoutButton";
import { Badge } from "@/components/ui";
import { can, isTenantOwner, requirePageSession } from "@/server/page";

export const dynamic = "force-dynamic";

const NAV: { href: string; label: string; permissions: Permission[]; ownerOnly?: boolean }[] = [
  { href: "/", label: "Overview", permissions: ["analytics.view"] },
  { href: "/servers", label: "Servers", permissions: [] },
  { href: "/moderation", label: "Moderation", permissions: ["moderation.view"] },
  { href: "/security", label: "Security", permissions: ["security.view"] },
  { href: "/minecraft", label: "Minecraft", permissions: ["minecraft.view"] },
  { href: "/community", label: "Community", permissions: ["community.view", "tickets.view"] },
  { href: "/notifications", label: "Notifications", permissions: ["channels.manage"] },
  { href: "/channels", label: "Channels", permissions: ["channels.manage"] },
  {
    href: "/setup",
    label: "Server Setup",
    permissions: [],
    ownerOnly: true,
  },
  {
    href: "/admin",
    label: "Administration",
    permissions: ["members.view", "system.view", "audit.view", "backups.manage"],
  },
  {
    href: "/settings/subscription",
    label: "Plan",
    permissions: ["subscription.view"],
  },
  { href: "/platform", label: "Platform", permissions: [] },
];

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  const { session } = await requirePageSession("/", { requireTenant: false });
  const items = NAV.filter((item) => {
    if (item.href === "/platform") return session.isOwner;
    if (item.href === "/servers") return true;
    if (!session.tenant) return false;
    if (item.ownerOnly) return isTenantOwner(session);
    return item.permissions.some((permission) => can(session, permission));
  });

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-800 bg-slate-950/80 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-4 px-4 py-3">
          <Link href={session.tenant ? "/" : "/servers"} className="text-base font-semibold text-slate-100">
            Guardian
          </Link>
          {session.tenant && (
            <form action="/api/tenants/select" method="post" className="flex items-center gap-2">
              <input type="hidden" name="csrf" value={session.session.csrfToken} />
              <label htmlFor="tenant-switcher" className="sr-only">
                Discord server
              </label>
              <select
                id="tenant-switcher"
                name="tenant"
                defaultValue={session.tenant.id}
                className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-sm text-slate-200"
              >
                {session.tenants.map((entry) => (
                  <option key={entry.tenant.id} value={entry.tenant.id}>
                    {entry.tenant.name ?? entry.tenant.guildId}
                  </option>
                ))}
              </select>
              <button
                type="submit"
                className="rounded-lg border border-slate-700 px-2 py-1.5 text-sm text-slate-300 hover:bg-slate-800"
              >
                Switch
              </button>
            </form>
          )}
          <nav className="flex flex-wrap gap-1">
            {items.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="rounded-lg px-3 py-1.5 text-sm text-slate-300 hover:bg-slate-800"
              >
                {item.label}
              </Link>
            ))}
            {session.isOwner && (
              <Link
                href="/platform"
                className="rounded-lg px-3 py-1.5 text-sm text-amber-300 hover:bg-slate-800"
              >
                Platform
              </Link>
            )}
          </nav>
          <div className="ml-auto flex items-center gap-3">
            <span className="hidden text-sm text-slate-300 sm:inline">
              {session.user.globalName ?? session.user.username ?? session.session.discordId}
            </span>
            {session.isOwner && <Badge tone="info">Platform Owner</Badge>}
            {!session.isOwner && session.tenantRole && <Badge tone="info">{session.tenantRole}</Badge>}
            <LogoutButton />
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-4 py-6">{children}</main>
    </div>
  );
}
