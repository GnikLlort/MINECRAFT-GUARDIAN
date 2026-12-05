import { runWithTenant } from "@guardian/database";
import Link from "next/link";
import {
  ChannelManager,
  type CatalogEntry,
  type CategoryOption,
  type ChannelRow,
  type RoleOption,
} from "@/components/ChannelManager";
import type { Visibility } from "@/components/SetupWizard";
import { Denied, PageHeader } from "@/components/ui";
import { can, requirePageSession, isTenantOwner } from "@/server/page";
import { NOTIFICATION_CATEGORIES, VISIBILITY_LABELS, getNotificationCategory } from "@guardian/notifications";

export const dynamic = "force-dynamic";

export default async function ChannelsPage() {
  const { services, session } = await requirePageSession("/channels");
  if (!session.tenant) throw new Error("Tenant required");
  return runWithTenant(
    {
      tenantId: session.tenant.id,
      guildId: session.tenant.guildId,
      actor: { id: session.user.discordId, sessionId: session.session.id, type: "discord", purpose: "user" },
    },
    async () => {
      if (!can(session, "channels.manage")) return <Denied />;

      let snapshot;
      try {
        snapshot = await services.channelDirectory.snapshot();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "The Discord server could not be read";
        return (
          <>
            <PageHeader title="Channels" />
            <p className="rounded-xl border border-red-800 bg-red-950/40 p-4 text-sm text-red-200">
              The Discord server could not be read: {message}.
            </p>
          </>
        );
      }

      const channels: ChannelRow[] = snapshot.channels.map((channel) => ({
        id: channel.id,
        name: channel.name,
        parentId: channel.parentId,
        parentName: channel.parentName,
        topic: channel.topic,
        visibility: channel.visibility,
        accessible: channel.accessible,
        permissionsOk: channel.permissions?.ok ?? false,
        missing: channel.permissions?.missing ?? [],
        error: channel.error,
        managed:
          channel.managed === null
            ? null
            : { purpose: channel.managed.purpose, visibility: channel.managed.visibility },
        routes: channel.routes.map((id) => {
          const definition = getNotificationCategory(id);
          return { id, label: definition?.label ?? id, sensitive: definition?.sensitive ?? false };
        }),
      }));
      const categories: CategoryOption[] = snapshot.categories.map((category) => ({
        id: category.id,
        name: category.name,
      }));
      const roles: RoleOption[] = snapshot.roles.map((role) => ({
        id: role.id,
        name: role.name,
        managed: role.managed,
      }));
      const catalog: CatalogEntry[] = NOTIFICATION_CATEGORIES.map((definition) => ({
        id: definition.id,
        label: definition.label,
        sensitive: definition.sensitive,
      }));

      return (
        <>
          <PageHeader
            title="Channels"
            description={`Every text channel the bot can see in ${snapshot.guild.name}, with the notifications routed to it. ${
              isTenantOwner(session)
                ? "You can rename channels and apply a visibility preset here."
                : "Only the server owner can change channels."
            }`}
          />
          <div className="mb-4 flex flex-wrap gap-3 text-sm">
            <Link href="/notifications" className="text-sky-400 hover:underline">
              Notification routes
            </Link>
            {isTenantOwner(session) && (
              <Link href="/setup" className="text-sky-400 hover:underline">
                Set Up My Discord Server
              </Link>
            )}
          </div>
          {snapshot.missingGuildPermissions.length > 0 && (
            <p className="mb-4 rounded-xl border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
              The bot is missing these server permissions: {snapshot.missingGuildPermissions.join(", ")}.
            </p>
          )}
          <ChannelManager
            channels={channels}
            categories={categories}
            roles={roles}
            catalog={catalog}
            canManage={isTenantOwner(session)}
            visibilityLabels={VISIBILITY_LABELS as Record<Visibility, string>}
          />
        </>
      );
    },
  );
}
