import { ActionButton } from "@/components/ActionButton";
import {
  Badge,
  Card,
  Denied,
  Empty,
  Mono,
  PageHeader,
  Stat,
  Table,
  Td,
  Th,
  statusTone,
} from "@/components/ui";
import { formatDate, formatNumber, formatPercent } from "@/lib/format";
import { can, requirePageSession } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function MinecraftPage() {
  const { services, session } = await requirePageSession("/minecraft");
  if (!can(session, "minecraft.view")) return <Denied />;
  const [servers, metrics, incidents] = await Promise.all([
    services.monitor.listServers({ page: 1, pageSize: 50 }),
    services.analytics.minecraft({ days: 30 }),
    services.monitor.listIncidents({ status: "open", page: 1, pageSize: 20 }),
  ]);
  const uptimeById = new Map(metrics.servers.map((server) => [server.id, server]));
  const manage = can(session, "minecraft.manage");

  return (
    <>
      <PageHeader
        title="Minecraft"
        description="Status is only ever changed by a check that actually ran. Stale data means the worker is not running."
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Servers" value={formatNumber(metrics.totals.servers)} />
        <Stat label="Online" value={formatNumber(metrics.totals.online)} />
        <Stat label="Offline" value={formatNumber(metrics.totals.offline)} />
        <Stat label="30-day uptime" value={formatPercent(metrics.totals.averageUptimePercent)} />
      </div>

      <div className="mt-4">
        <Card title="Servers">
          {servers.items.length === 0 ? (
            <Empty>No servers are configured.</Empty>
          ) : (
            <Table
              head={
                <>
                  <Th>Name</Th>
                  <Th>Address</Th>
                  <Th>Status</Th>
                  <Th>Players</Th>
                  <Th>Latency</Th>
                  <Th>30-day uptime</Th>
                  <Th>Last check</Th>
                  <Th />
                </>
              }
            >
              {servers.items.map((server) => {
                const uptime = uptimeById.get(server.id);
                return (
                  <tr key={server.id}>
                    <Td>{server.name}</Td>
                    <Td>
                      <Mono>
                        {server.address}:{server.port}
                      </Mono>
                    </Td>
                    <Td>
                      <Badge tone={statusTone(server.status)}>{server.status}</Badge>
                      {!server.enabled && <Badge>disabled</Badge>}
                    </Td>
                    <Td>
                      {server.lastPlayersOnline === null
                        ? "—"
                        : `${server.lastPlayersOnline} / ${server.lastPlayersMax ?? "?"}`}
                    </Td>
                    <Td>{server.lastLatencyMs === null ? "—" : `${server.lastLatencyMs} ms`}</Td>
                    <Td>{formatPercent(uptime?.uptimePercent ?? null)}</Td>
                    <Td>{formatDate(server.lastCheckAt)}</Td>
                    <Td>
                      {manage && (
                        <ActionButton label="Check now" url={`/api/minecraft/servers/${server.id}/check`} />
                      )}
                    </Td>
                  </tr>
                );
              })}
            </Table>
          )}
        </Card>
      </div>

      <div className="mt-4">
        <Card title="Open incidents">
          {incidents.items.length === 0 ? (
            <Empty>No open incidents.</Empty>
          ) : (
            <Table
              head={
                <>
                  <Th>Server</Th>
                  <Th>Started</Th>
                  <Th>Reason</Th>
                  <Th>Suppressed</Th>
                </>
              }
            >
              {incidents.items.map((incident) => (
                <tr key={incident.id}>
                  <Td>
                    <Mono>{incident.serverId.slice(0, 8)}…</Mono>
                  </Td>
                  <Td>{formatDate(incident.startedAt)}</Td>
                  <Td>{incident.failureReason ?? "—"}</Td>
                  <Td>{incident.maintenanceSuppressed ? <Badge tone="info">maintenance</Badge> : "—"}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      </div>
    </>
  );
}
