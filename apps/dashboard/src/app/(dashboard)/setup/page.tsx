import { runWithTenant } from "@guardian/database";
import Link from "next/link";
import { SetupWizard, type SetupPlanView, type Visibility } from "@/components/SetupWizard";
import { PageHeader } from "@/components/ui";
import { requirePageSession, isTenantOwner } from "@/server/page";
import { VISIBILITY_LABELS } from "@guardian/notifications";

export const dynamic = "force-dynamic";

export default async function SetupPage() {
  const { services, session } = await requirePageSession("/setup");
  if (!session.tenant) throw new Error("Tenant required");
  return runWithTenant(
    {
      tenantId: session.tenant.id,
      guildId: session.tenant.guildId,
      actor: { id: session.user.discordId, sessionId: session.session.id, type: "discord", purpose: "user" },
    },
    async () => {
      if (!isTenantOwner(session)) {
        return (
          <>
            <PageHeader title="Set Up My Discord Server" />
            <p className="rounded-xl border border-amber-800 bg-amber-950/40 p-4 text-sm text-amber-200">
              Only the server owner can run the automatic setup. Staff with the channel permission can still
              manage notification destinations on the{" "}
              <Link href="/notifications" className="underline">
                Notifications
              </Link>{" "}
              page.
            </p>
          </>
        );
      }

      let plan;
      try {
        plan = await services.serverSetup.plan();
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "The Discord server could not be read";
        return (
          <>
            <PageHeader title="Set Up My Discord Server" />
            <p className="rounded-xl border border-red-800 bg-red-950/40 p-4 text-sm text-red-200">
              The Discord server could not be read: {message}. Check that the bot is in the server and that
              its token is valid.
            </p>
          </>
        );
      }

      const view: SetupPlanView = {
        guild: plan.guild,
        missingPermissions: plan.missingPermissions,
        canCreateChannels: plan.canCreateChannels,
        canCreateRoles: plan.canCreateRoles,
        roles: plan.roles,
        running: plan.running,
        operations: plan.operations.map((operation) => ({
          ...operation,
          createdAt: operation.createdAt.toISOString(),
          finishedAt: operation.finishedAt ? operation.finishedAt.toISOString() : null,
        })),
        groups: plan.groups.map((group) => ({
          key: group.key,
          label: group.label,
          description: group.description,
          category: group.category,
          channels: group.channels.map((channel) => ({
            key: channel.key,
            name: channel.name,
            topic: channel.topic,
            visibility: channel.visibility,
            links: channel.links,
            action: channel.action,
            existingChannelId: channel.existingChannelId,
            existingChannelName: channel.existingChannelName,
            match: channel.match,
            candidates: channel.candidates,
            visibilityMismatch: channel.visibilityMismatch,
            hasOverwrites: channel.hasOverwrites,
            isNew: channel.isNew,
          })),
        })),
      };

      return (
        <>
          <PageHeader
            title="Set Up My Discord Server"
            description="Creates the channels your notifications need and points each notification category at the right one. Nothing is created until you confirm, nothing is deleted, and existing channels are only reused when you say so."
          />
          <SetupWizard plan={view} visibilityLabels={VISIBILITY_LABELS as Record<Visibility, string>} />
        </>
      );
    },
  );
}
