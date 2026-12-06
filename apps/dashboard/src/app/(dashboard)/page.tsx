import { BarChart, Card, Denied, Empty, PageHeader, Stat, Table, Td, Th } from "@/components/ui";
import { formatNumber } from "@/lib/format";
import { can, intParam, requirePageSession, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function OverviewPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const { services, session } = await requirePageSession();
  return withPageTenantScope(session, async () => {
    if (!can(session, "analytics.view")) return <Denied />;
    const days = intParam((await searchParams).days, 30, 1, 366);
    const range = { days };
    const [overview, activity] = await Promise.all([
      services.analytics.overview(range),
      services.analytics.activity(range, "day"),
    ]);

    return (
      <>
        <PageHeader
          title="Overview"
          description={`Last ${days} day(s). Counts are computed in the database and cached for 30 seconds.`}
        />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat
            label="Known members"
            value={formatNumber(overview.members.known)}
            hint={`${overview.members.verified} verified · ${overview.members.pending} pending`}
          />
          <Stat
            label="Moderation cases"
            value={formatNumber(overview.moderation.cases)}
            hint={`${overview.moderation.activePunishments} active · ${overview.moderation.pendingAppeals} appeals`}
          />
          <Stat
            label="Raid incidents"
            value={formatNumber(overview.security.raids)}
            hint={`${overview.security.activeLockdowns} active lockdown(s)`}
          />
          <Stat
            label="Open tickets"
            value={formatNumber(overview.community.openTickets)}
            hint={`${overview.community.ticketsOpened} opened in range`}
          />
        </div>

        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          <Card title="Moderation cases per day">
            {activity.series.moderationCases.some((value) => value > 0) ? (
              <BarChart values={activity.series.moderationCases} labels={activity.buckets} />
            ) : (
              <Empty>No moderation cases in this range.</Empty>
            )}
          </Card>
          <Card title="Security events per day">
            {activity.series.securityEvents.some((value) => value > 0) ? (
              <BarChart values={activity.series.securityEvents} labels={activity.buckets} />
            ) : (
              <Empty>No security events in this range.</Empty>
            )}
          </Card>
        </div>

        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          <Card title="Minecraft servers">
            <Stat
              label="Online"
              value={`${overview.minecraft.online} / ${overview.minecraft.servers}`}
              hint={`${overview.minecraft.offline} offline · ${overview.minecraft.openIncidents} open incident(s)`}
            />
          </Card>
          <Card title="Notifications">
            <Table
              head={
                <>
                  <Th>Sent</Th>
                  <Th>Pending</Th>
                  <Th>Failed</Th>
                </>
              }
            >
              <tr>
                <Td>{formatNumber(overview.notifications.sent)}</Td>
                <Td>{formatNumber(overview.notifications.pending)}</Td>
                <Td>{formatNumber(overview.notifications.failed)}</Td>
              </tr>
            </Table>
          </Card>
        </div>
      </>
    );
  });
}
