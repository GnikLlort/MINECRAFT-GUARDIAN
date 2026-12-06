import { listAutomodRules } from "@guardian/database";
import { ActionButton } from "@/components/ActionButton";
import { Badge, Card, Denied, Empty, Mono, PageHeader, Table, Td, Th, statusTone } from "@/components/ui";
import { formatDate, formatNumber } from "@/lib/format";
import { can, intParam, requirePageSession, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function ModerationPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const { services, session } = await requirePageSession("/moderation");
  return withPageTenantScope(session, async () => {
    if (!can(session, "moderation.view")) return <Denied />;
    const page = intParam((await searchParams).page, 1, 1, 1000);
    const db = services.database.db;

    const [cases, appeals, rules] = await Promise.all([
      services.moderation.listCases({ page, pageSize: 20 }),
      can(session, "moderation.manage_appeals")
        ? services.moderation.listAppeals({ status: "pending", page: 1, pageSize: 20 })
        : Promise.resolve(null),
      listAutomodRules(db, session.tenant?.guildId ?? services.config.discordGuildId),
    ]);

    return (
      <>
        <PageHeader title="Moderation" description={`${formatNumber(cases.total)} case(s).`} />

        <Card title="Recent cases">
          {cases.items.length === 0 ? (
            <Empty>No moderation cases yet.</Empty>
          ) : (
            <Table
              head={
                <>
                  <Th>#</Th>
                  <Th>Action</Th>
                  <Th>Member</Th>
                  <Th>Moderator</Th>
                  <Th>Reason</Th>
                  <Th>Source</Th>
                  <Th>Created</Th>
                </>
              }
            >
              {cases.items.map((item) => (
                <tr key={item.id}>
                  <Td>{item.caseNumber}</Td>
                  <Td>
                    <Badge tone={statusTone(item.action)}>{item.action}</Badge>
                  </Td>
                  <Td>
                    <Mono>{item.targetDiscordId}</Mono>
                  </Td>
                  <Td>
                    <Mono>{item.moderatorDiscordId}</Mono>
                  </Td>
                  <Td className="max-w-xs truncate" title={item.reason}>
                    {item.reason}
                  </Td>
                  <Td>{item.source}</Td>
                  <Td>{formatDate(item.createdAt)}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>

        {appeals !== null && (
          <div className="mt-4">
            <Card title="Pending appeals">
              {appeals.items.length === 0 ? (
                <Empty>No appeals are waiting for a decision.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Case</Th>
                      <Th>Member</Th>
                      <Th>Reason</Th>
                      <Th>Submitted</Th>
                      <Th>Decision</Th>
                    </>
                  }
                >
                  {appeals.items.map((appeal) => (
                    <tr key={appeal.id}>
                      <Td>
                        <Mono>{appeal.caseId.slice(0, 8)}…</Mono>
                      </Td>
                      <Td>
                        <Mono>{appeal.targetDiscordId}</Mono>
                      </Td>
                      <Td className="max-w-xs truncate" title={appeal.reason}>
                        {appeal.reason}
                      </Td>
                      <Td>{formatDate(appeal.createdAt)}</Td>
                      <Td>
                        <div className="flex gap-2">
                          <ActionButton
                            label="Approve"
                            url={`/api/moderation/appeals/${appeal.id}`}
                            body={{ decision: "approved", notes: "Approved from the dashboard" }}
                            confirm="Approve this appeal and lift the punishment?"
                          />
                          <ActionButton
                            label="Deny"
                            variant="danger"
                            url={`/api/moderation/appeals/${appeal.id}`}
                            body={{ decision: "denied", notes: "Denied from the dashboard" }}
                            confirm="Deny this appeal?"
                          />
                        </div>
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        <div className="mt-4">
          <Card title="Automod rules">
            {rules.length === 0 ? (
              <Empty>No automod rules are configured.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Name</Th>
                    <Th>Type</Th>
                    <Th>Action</Th>
                    <Th>Enabled</Th>
                  </>
                }
              >
                {rules.map((rule) => (
                  <tr key={rule.id}>
                    <Td>{rule.name}</Td>
                    <Td>{rule.type}</Td>
                    <Td>
                      <Badge tone={statusTone(rule.action)}>{rule.action}</Badge>
                    </Td>
                    <Td>{rule.enabled ? <Badge tone="success">enabled</Badge> : <Badge>disabled</Badge>}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        </div>
      </>
    );
  });
}
