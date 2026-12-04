import { redirect } from "next/navigation";
import { OnboardingActions } from "@/components/OnboardingActions";
import { Badge, Card } from "@/components/ui";
import { isTenantOwner, requirePageSession } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function OnboardingPage({
  searchParams,
}: {
  searchParams: Promise<{ installed?: string; missing?: string }>;
}) {
  const { session, services } = await requirePageSession("/onboarding");
  if (!isTenantOwner(session)) redirect("/");
  const tenant = session.tenant;
  if (!tenant) redirect("/servers");

  const params = await searchParams;
  let installed = tenant.botInstalled;
  let missing = (params.missing ?? "").split(",").filter(Boolean);
  try {
    const refreshed = await services.install.refreshTenant(tenant);
    installed = refreshed.installed;
    if (missing.length === 0) missing = refreshed.missingPermissions;
  } catch (error) {
    services.logger.warn({ err: error }, "onboarding: could not verify bot");
  }

  let channels: { id: string; name: string }[] = [];
  let roles = 0;
  try {
    const [guildChannels, guildRoles] = await Promise.all([
      services.discord.getChannels(),
      services.discord.getRoles(),
    ]);
    channels = guildChannels
      .filter((channel) => channel.type === 0 || channel.type === 5)
      .map((channel) => ({ id: channel.id, name: channel.name }));
    roles = guildRoles.length;
  } catch (error) {
    services.logger.warn({ err: error }, "onboarding: could not read channels");
  }

  const routes = await services.dispatcher.routes().catch(() => []);
  const configured = routes.filter((route) => route.channelId).length;

  const steps = [
    {
      title: "1. Guardian is in your server",
      done: installed,
      body: installed ? "The bot is installed." : "The bot is not in this server. Re-add it from the server list.",
    },
    {
      title: "2. Permissions",
      done: installed && missing.length === 0,
      body:
        missing.length === 0
          ? "All required permissions are granted. Administrator is never required."
          : `Missing: ${missing.join(", ")}. Update the bot's role in Server Settings → Roles.`,
    },
    {
      title: "3. Channels and roles detected",
      done: channels.length > 0 && roles > 0,
      body: `${channels.length} text channel(s), ${roles} role(s) available. Existing channels are reused; nothing is renamed.`,
    },
    {
      title: "4. Notification channel",
      done: configured > 0,
      body:
        configured > 0
          ? `${configured} notification categories already have a destination.`
          : "Choose an existing channel below. Categories without a destination can be pointed at it.",
    },
  ];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-100">Set up {tenant.name ?? tenant.guildId}</h1>
        <p className="text-sm text-slate-400">
          Four checks, no surprises. Channel creation only happens from the preview screen after you confirm it.
        </p>
        {params.installed && (
          <p className="mt-3 rounded-lg border border-emerald-800 bg-emerald-950/40 p-3 text-sm text-emerald-200">
            {params.installed === "new" ? "Guardian was installed." : "Guardian was already installed; the server was refreshed."}
          </p>
        )}
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {steps.map((step) => (
          <Card key={step.title}>
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-sm font-semibold text-slate-100">{step.title}</h2>
              <Badge tone={step.done ? "success" : "warning"}>{step.done ? "Done" : "Action needed"}</Badge>
            </div>
            <p className="mt-2 text-sm text-slate-400">{step.body}</p>
          </Card>
        ))}
      </div>

      <Card title="Actions">
        {channels.length === 0 ? (
          <p className="text-sm text-amber-200">
            Guardian cannot see this server&apos;s channels. Grant View Channels, or re-add the bot with the required
            permissions.
          </p>
        ) : (
          <OnboardingActions
            csrf={session.session.csrfToken}
            channels={channels}
            initialChannelId={routes.find((route) => route.channelId)?.channelId ?? null}
            disabled={!installed}
          />
        )}
      </Card>

      <p className="text-xs text-slate-500">
        Nothing is modified without approval. The wizard never creates roles or channels by itself; “Preview &amp;
        create” opens the existing setup flow, which shows every change before applying it and reuses matching
        channels.
      </p>
    </div>
  );
}
