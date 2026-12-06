import { listQuarantineRecords, listRaidIncidents, listSecurityEvents } from "@guardian/database";
import type { SecuritySettingName } from "@guardian/security";
import { ActionButton } from "@/components/ActionButton";
import { Badge, Card, Denied, Empty, Mono, PageHeader, Table, Td, Th, statusTone } from "@/components/ui";
import { formatDate } from "@/lib/format";
import { can, isTenantOwner, requirePageSession, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

const SETTINGS: SecuritySettingName[] = ["verification", "risk", "raid", "lockdown", "spam", "quarantine"];

export default async function SecurityPage() {
  const { services, session } = await requirePageSession("/security");
  return withPageTenantScope(session, async () => {
    if (!can(session, "security.view")) return <Denied />;
    const db = services.database.db;
    const guildId = session.tenant?.guildId ?? services.config.discordGuildId;
    const isOwner = isTenantOwner(session);

    const [settings, lockdown, raids, quarantine, events] = await Promise.all([
      Promise.all(SETTINGS.map(async (name) => [name, await services.security.get(name)] as const)),
      services.lockdown.getActive(guildId),
      listRaidIncidents(db, { page: 1, pageSize: 10 }),
      can(session, "security.quarantine")
        ? listQuarantineRecords(db, { status: "active", page: 1, pageSize: 20 })
        : Promise.resolve(null),
      listSecurityEvents(db, { page: 1, pageSize: 20 }),
    ]);

    return (
      <>
        <PageHeader title="Security" description="Verification, anti-raid, quarantine and lockdown." />

        <div className="grid gap-3 lg:grid-cols-2">
          <Card
            title="Lockdown"
            actions={
              isOwner ? (
                lockdown ? (
                  <ActionButton
                    label="Release"
                    variant="danger"
                    url="/api/security/lockdown"
                    body={{ action: "release", reason: "Released from the dashboard" }}
                    confirm="Restore the channel permissions recorded before the lockdown?"
                  />
                ) : (
                  <ActionButton
                    label="Activate"
                    variant="danger"
                    url="/api/security/lockdown"
                    body={{ action: "activate", reason: "Activated from the dashboard" }}
                    confirm="Lock every managed channel now?"
                  />
                )
              ) : (
                <Badge>owner only</Badge>
              )
            }
          >
            {lockdown ? (
              <p className="text-sm text-red-300">
                Active since {formatDate(lockdown.triggeredAt)} — {lockdown.reason}
              </p>
            ) : (
              <p className="text-sm text-slate-400">No lockdown is active.</p>
            )}
          </Card>

          <Card title="Raid incidents">
            {raids.items.length === 0 ? (
              <Empty>No raid incidents recorded.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Type</Th>
                    <Th>Status</Th>
                    <Th>Started</Th>
                  </>
                }
              >
                {raids.items.map((raid) => (
                  <tr key={raid.id}>
                    <Td>{raid.type}</Td>
                    <Td>
                      <Badge tone={statusTone(raid.status)}>{raid.status}</Badge>
                    </Td>
                    <Td>{formatDate(raid.startedAt)}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>

        {quarantine !== null && (
          <div className="mt-4">
            <Card title="Quarantine">
              {quarantine.items.length === 0 ? (
                <Empty>Nobody is in quarantine.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Member</Th>
                      <Th>Reason</Th>
                      <Th>Since</Th>
                      <Th>Expires</Th>
                      <Th />
                    </>
                  }
                >
                  {quarantine.items.map((record) => (
                    <tr key={record.id}>
                      <Td>
                        <Mono>{record.discordId}</Mono>
                      </Td>
                      <Td className="max-w-xs truncate" title={record.reason}>
                        {record.reason}
                      </Td>
                      <Td>{formatDate(record.quarantinedAt)}</Td>
                      <Td>{formatDate(record.expiresAt)}</Td>
                      <Td>
                        <ActionButton
                          label="Release"
                          url="/api/security/quarantine"
                          body={{ discordId: record.discordId, reason: "Released from the dashboard" }}
                          confirm="Release this member from quarantine?"
                        />
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        <div className="mt-4">
          <Card title="Security events">
            {events.items.length === 0 ? (
              <Empty>No security events recorded.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Severity</Th>
                    <Th>Type</Th>
                    <Th>Description</Th>
                    <Th>Member</Th>
                    <Th>When</Th>
                  </>
                }
              >
                {events.items.map((event) => (
                  <tr key={event.id}>
                    <Td>
                      <Badge tone={statusTone(event.severity)}>{event.severity}</Badge>
                    </Td>
                    <Td>{event.type}</Td>
                    <Td className="max-w-md truncate" title={event.description}>
                      {event.description}
                    </Td>
                    <Td>{event.discordId ? <Mono>{event.discordId}</Mono> : "—"}</Td>
                    <Td>{formatDate(event.createdAt)}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>

        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          {settings.map(([name, value]) => (
            <Card key={name} title={`${name} settings`}>
              <pre className="max-h-72 overflow-auto rounded-lg bg-slate-950 p-3 text-xs text-slate-300">
                {JSON.stringify(value, null, 2)}
              </pre>
            </Card>
          ))}
        </div>
      </>
    );
  });
}
