import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/ActionButton";
import { ServerSettingsForm, type ChannelChoice, type ServerSettings } from "@/components/ServerSettingsForm";
import {
  Badge,
  BarChart,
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
import { formatDate, formatDuration, formatNumber, formatPercent } from "@/lib/format";
import { can, requirePageSession, isTenantOwner, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function MinecraftServerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const { services, session } = await requirePageSession(`/minecraft/${id}`);
  return withPageTenantScope(session, async () => {
    if (!can(session, "minecraft.view")) return <Denied />;

    let detail;
    try {
      detail = await services.monitor.getServer(id);
    } catch {
      notFound();
    }
    const { server, summary30d, openIncident, maintenanceWindow, stale } = detail;
    const [incidents, checks, windows, uptime] = await Promise.all([
      services.monitor.listIncidents({ serverId: id, page: 1, pageSize: 25 }),
      services.monitor.listChecks({ serverId: id, page: 1, pageSize: 20 }),
      services.monitor.listMaintenanceWindows({ serverId: id, page: 1, pageSize: 10 }),
      services.monitor.listUptime({ serverId: id, granularity: "daily", limit: 30 }),
    ]);

    let channels: ChannelChoice[] = [];
    if (isTenantOwner(session)) {
      try {
        const snapshot = await services.channelDirectory.snapshot();
        channels = snapshot.channels
          .filter((channel) => channel.selectable && channel.accessible && channel.permissions?.ok === true)
          .map((channel) => ({
            id: channel.id,
            label: channel.parentName ? `${channel.parentName} / #${channel.name}` : `#${channel.name}`,
          }));
      } catch {
        channels = [];
      }
    }

    const settings: ServerSettings = {
      id: server.id,
      name: server.name,
      edition: server.edition,
      address: server.address,
      port: server.port,
      transport: server.transport,
      enabled: server.enabled,
      pollingIntervalSeconds: server.pollingIntervalSeconds,
      timeoutMs: server.timeoutMs,
      failuresBeforeOffline: server.failuresBeforeOffline,
      successesBeforeOnline: server.successesBeforeOnline,
      notificationChannelId: server.notificationChannelId,
      notifyOnOffline: server.notifyOnOffline,
      notifyOnRecovery: server.notifyOnRecovery,
      offlineChannelId: server.offlineChannelId,
      recoveryChannelId: server.recoveryChannelId,
      errorChannelId: server.errorChannelId,
      maintenanceChannelId: server.maintenanceChannelId,
      notifyOnError: server.notifyOnError,
      notifyOnMaintenance: server.notifyOnMaintenance,
      notifyOnStatusUpdate: server.notifyOnStatusUpdate,
    };

    return (
      <>
        <div className="mb-2">
          <Link href="/minecraft" className="text-sm text-sky-400 hover:underline">
            ← All servers
          </Link>
        </div>
        <PageHeader
          title={server.name}
          description={`${server.address}:${server.port} · ${server.edition} · checked every ${server.pollingIntervalSeconds} seconds`}
        />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge tone={statusTone(server.status)}>{server.status}</Badge>
          {!server.enabled && <Badge>disabled</Badge>}
          {stale && <Badge tone="warning">stale: no recent check</Badge>}
          {maintenanceWindow !== null && <Badge tone="info">maintenance: {maintenanceWindow.title}</Badge>}
          {isTenantOwner(session) && (
            <ActionButton label="Check now" url={`/api/minecraft/servers/${server.id}/check`} />
          )}
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat
            label="30-day uptime"
            value={formatPercent(summary30d.uptimePercent)}
            hint={`${formatNumber(summary30d.successfulChecks)} of ${formatNumber(summary30d.totalChecks)} checks`}
          />
          <Stat
            label="Players"
            value={
              server.lastPlayersOnline === null
                ? "—"
                : `${server.lastPlayersOnline} / ${server.lastPlayersMax ?? "?"}`
            }
          />
          <Stat
            label="Latency"
            value={server.lastLatencyMs === null ? "—" : `${server.lastLatencyMs} ms`}
            hint={
              summary30d.avgLatencyMs === null ? undefined : `30-day average ${summary30d.avgLatencyMs} ms`
            }
          />
          <Stat
            label="Last check"
            value={formatDate(server.lastCheckAt)}
            hint={server.lastVersion === null ? undefined : `Version ${server.lastVersion}`}
          />
        </div>

        {server.lastErrorMessage !== null && (
          <p className="mt-3 rounded-xl border border-red-800 bg-red-950/40 p-3 text-sm text-red-200">
            Last error: {server.lastErrorMessage}
            {server.lastErrorCode !== null && <span className="text-red-400"> ({server.lastErrorCode})</span>}
          </p>
        )}
        {openIncident !== null && (
          <p className="mt-3 rounded-xl border border-amber-800 bg-amber-950/40 p-3 text-sm text-amber-200">
            Open incident since {formatDate(openIncident.startedAt)}
            {openIncident.failureReason !== null && `: ${openIncident.failureReason}`}
          </p>
        )}

        <div className="mt-4">
          <Card title="Daily uptime (last 30 days)">
            {uptime.length === 0 ? (
              <Empty>No rolled-up history yet. The worker aggregates it as checks come in.</Empty>
            ) : (
              <>
                <BarChart
                  values={uptime.map((bucket) => Number(bucket.uptimePercent))}
                  labels={uptime.map(
                    (bucket) => `${bucket.bucketStart.toISOString().slice(0, 10)}: ${bucket.uptimePercent}%`,
                  )}
                />
                <p className="mt-2 text-xs text-slate-500">
                  Each bar is the share of successful checks that day.
                </p>
              </>
            )}
          </Card>
        </div>

        <div className="mt-4">
          <Card title="Incidents">
            {incidents.items.length === 0 ? (
              <Empty>No incidents recorded.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Status</Th>
                    <Th>Started</Th>
                    <Th>Detected</Th>
                    <Th>Resolved</Th>
                    <Th>Outage</Th>
                    <Th>Recovered after</Th>
                    <Th>Reason</Th>
                  </>
                }
              >
                {incidents.items.map((incident) => (
                  <tr key={incident.id}>
                    <Td>
                      <Badge tone={statusTone(incident.status)}>{incident.status}</Badge>
                      {incident.maintenanceSuppressed && <Badge tone="info">maintenance</Badge>}
                    </Td>
                    <Td>{formatDate(incident.startedAt)}</Td>
                    <Td>{formatDate(incident.detectedAt)}</Td>
                    <Td>{formatDate(incident.resolvedAt)}</Td>
                    <Td>{formatDuration(incident.durationSeconds)}</Td>
                    <Td>{formatDuration(incident.recoverySeconds)}</Td>
                    <Td className="max-w-xs text-xs text-slate-400">{incident.failureReason ?? "—"}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <Card title="Recent checks">
            {checks.items.length === 0 ? (
              <Empty>No checks yet.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Time</Th>
                    <Th>Result</Th>
                    <Th>Latency</Th>
                    <Th>Players</Th>
                    <Th>Error</Th>
                  </>
                }
              >
                {checks.items.map((check) => (
                  <tr key={check.id}>
                    <Td>{formatDate(check.checkedAt)}</Td>
                    <Td>
                      <Badge tone={check.online ? "success" : "danger"}>
                        {check.online ? "online" : "offline"}
                      </Badge>
                    </Td>
                    <Td>{check.latencyMs === null ? "—" : `${check.latencyMs} ms`}</Td>
                    <Td>
                      {check.playersOnline === null
                        ? "—"
                        : `${check.playersOnline} / ${check.playersMax ?? "?"}`}
                    </Td>
                    <Td className="max-w-xs text-xs text-slate-400">
                      {check.errorMessage ?? check.errorCode ?? "—"}
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
          <Card title="Maintenance windows">
            {windows.items.length === 0 ? (
              <Empty>No maintenance windows.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Title</Th>
                    <Th>Starts</Th>
                    <Th>Ends</Th>
                    <Th>Pauses alerts</Th>
                  </>
                }
              >
                {windows.items.map((window) => (
                  <tr key={window.id}>
                    <Td>{window.title}</Td>
                    <Td>{formatDate(window.startsAt)}</Td>
                    <Td>{formatDate(window.endsAt)}</Td>
                    <Td>{window.suppressNotifications ? "yes" : "no"}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>

        <div className="mt-6">
          {isTenantOwner(session) ? (
            <ServerSettingsForm key={server.updatedAt.toISOString()} server={settings} channels={channels} />
          ) : (
            <p className="text-sm text-slate-500">Only the server owner can change this server.</p>
          )}
        </div>
        <p className="mt-4 text-xs text-slate-600">
          Server ID <Mono>{server.id}</Mono>
        </p>
      </>
    );
  });
}
