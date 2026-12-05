import { runWithTenant } from "@guardian/database";
import Link from "next/link";
import { NotificationManager, type ChannelOption, type RouteView } from "@/components/NotificationManager";
import { Denied, PageHeader } from "@/components/ui";
import { can, requirePageSession, isTenantOwner } from "@/server/page";
import { overrideCounts } from "@/server/routes/notifications";
import { NOTIFICATION_GROUPS } from "@guardian/notifications";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const { services, session } = await requirePageSession("/notifications");
  if (!session.tenant) throw new Error("Tenant required");
  return runWithTenant(
    {
      tenantId: session.tenant.id,
      guildId: session.tenant.guildId,
      actor: { id: session.user.discordId, sessionId: session.session.id, type: "discord", purpose: "user" },
    },
    async () => {
      if (!can(session, "channels.manage")) return <Denied />;
      let routes: Awaited<ReturnType<typeof services.dispatcher.routes>>;
      let snapshot: Awaited<ReturnType<typeof services.channelDirectory.snapshot>>;
      let overrides: Awaited<ReturnType<typeof overrideCounts>>;
      try {
        [routes, snapshot, overrides] = await Promise.all([
          services.dispatcher.routes(),
          services.channelDirectory.snapshot(),
          overrideCounts(services.database.db),
        ]);
      } catch (error) {
        services.logger.warn({ err: error }, "notifications: could not load server channels or routes");
        return (
          <>
            <PageHeader title="Notifications" />
            <p className="rounded-xl border border-red-800 bg-red-950/40 p-4 text-sm text-red-200">
              Notifications could not be loaded. Check that the selected Discord server is correct and
              Guardian is installed there. If the problem continues, check the dashboard logs.
            </p>
          </>
        );
      }
      const channels: ChannelOption[] = snapshot.channels
        .filter((channel) => channel.selectable)
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          parentName: channel.parentName,
          visibility: channel.visibility,
          accessible: channel.accessible,
          permissionsOk: channel.permissions?.ok ?? false,
          missing: channel.permissions?.missing ?? [],
          error: channel.error,
        }));
      const view: RouteView[] = routes.map((route) => ({
        category: route.category,
        group: route.group,
        label: route.label,
        description: route.description,
        sensitive: route.sensitive,
        active: route.active,
        configured: route.configured,
        enabled: route.enabled,
        channelId: route.channelId,
        overrideCount: overrides[route.category] ?? 0,
      }));
      const groups = NOTIFICATION_GROUPS.filter((group) =>
        routes.some((route) => route.group === group.id),
      ).map((group) => ({
        id: group.id,
        label: group.label,
        description: group.description,
      }));

      return (
        <>
          <PageHeader
            title="Notifications"
            description={`Choose where each kind of notification is sent in ${snapshot.guild.name}. Changes take effect within a few seconds; the bot does not need to restart.`}
          />
          <div className="mb-4 flex flex-wrap gap-3 text-sm">
            <Link href="/notifications/history" className="text-sky-400 hover:underline">
              Notification history
            </Link>
            {isTenantOwner(session) && (
              <Link href="/setup" className="text-sky-400 hover:underline">
                Set Up My Discord Server
              </Link>
            )}
          </div>
          <NotificationManager
            routes={view}
            channels={channels}
            groups={groups}
            missingGuildPermissions={snapshot.missingGuildPermissions}
          />
        </>
      );
    },
  );
}
