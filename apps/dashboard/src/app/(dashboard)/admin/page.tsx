import { desc } from "drizzle-orm";
import { listBackupFiles } from "@guardian/backup";
import {
  backups as backupRecords,
  listAuditLogs,
  listTenantAdministratorsWithProfiles,
  scheduledJobs,
} from "@guardian/database";
import { ActionButton } from "@/components/ActionButton";
import { Badge, Card, Denied, Empty, Mono, PageHeader, Table, Td, Th, statusTone } from "@/components/ui";
import { formatBytes, formatDate } from "@/lib/format";
import { can, canAny, requirePageSession, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const { services, session } = await requirePageSession("/admin");
  return withPageTenantScope(session, async () => {
    if (!session.isOwner && !canAny(session, ["members.view", "system.view", "audit.view"]))
      return <Denied />;
    const db = services.database.db;

    const [administrators, sessions, audit, backups, files, jobs] = await Promise.all([
      can(session, "members.view") && session.tenant
        ? listTenantAdministratorsWithProfiles(db, services.authDatabase.db, session.tenant.id)
        : Promise.resolve(null),
      services.auth.listSessions(session.session.discordId),
      can(session, "audit.view") ? listAuditLogs(db, { page: 1, pageSize: 25 }) : Promise.resolve(null),
      session.isOwner
        ? db.select().from(backupRecords).orderBy(desc(backupRecords.startedAt)).limit(10)
        : Promise.resolve(null),
      session.isOwner ? listBackupFiles(services.config.backupDir).catch(() => []) : Promise.resolve(null),
      can(session, "system.view")
        ? db.select().from(scheduledJobs).orderBy(scheduledJobs.queue)
        : Promise.resolve(null),
    ]);

    return (
      <>
        <PageHeader
          title="Administration"
          description="Roles, sessions, audit trail, backups and scheduled jobs."
        />

        {administrators !== null && (
          <Card title="Accounts with a role">
            {administrators.length === 0 ? (
              <Empty>No accounts hold a role.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Account</Th>
                    <Th>Discord ID</Th>
                    <Th>Roles</Th>
                    <Th>Last login</Th>
                  </>
                }
              >
                {administrators.map((admin) => (
                  <tr key={admin.discordId}>
                    <Td>{admin.globalName ?? admin.username ?? "—"}</Td>
                    <Td>
                      <Mono>{admin.discordId}</Mono>
                    </Td>
                    <Td>
                      <span className="flex flex-wrap gap-1">
                        {admin.roles.map((role) => (
                          <Badge key={role} tone={role === "OWNER" ? "info" : "neutral"}>
                            {role}
                          </Badge>
                        ))}
                      </span>
                    </Td>
                    <Td>{formatDate(admin.lastLoginAt)}</Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        )}

        <div className="mt-4">
          <Card title="Your sessions">
            <Table
              head={
                <>
                  <Th>Started</Th>
                  <Th>Last active</Th>
                  <Th>Address</Th>
                  <Th>Expires</Th>
                  <Th />
                </>
              }
            >
              {sessions.map((item) => (
                <tr key={item.id}>
                  <Td>{formatDate(item.createdAt)}</Td>
                  <Td>{formatDate(item.lastActiveAt)}</Td>
                  <Td>{item.ipAddress ?? "—"}</Td>
                  <Td>{formatDate(item.expiresAt)}</Td>
                  <Td>
                    {item.id === session.session.id ? (
                      <Badge tone="success">current</Badge>
                    ) : (
                      <ActionButton
                        label="Revoke"
                        variant="danger"
                        url="/api/admin/sessions"
                        body={{ sessionId: item.id }}
                        confirm="Revoke that session?"
                      />
                    )}
                  </Td>
                </tr>
              ))}
            </Table>
          </Card>
        </div>

        {audit !== null && (
          <div className="mt-4">
            <Card
              title="Audit log"
              actions={<span className="text-xs text-slate-500">{audit.total} event(s)</span>}
            >
              {audit.items.length === 0 ? (
                <Empty>No audit events.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>When</Th>
                      <Th>Action</Th>
                      <Th>Actor</Th>
                      <Th>Target</Th>
                      <Th>Result</Th>
                    </>
                  }
                >
                  {audit.items.map((event) => (
                    <tr key={event.id}>
                      <Td>{formatDate(event.createdAt)}</Td>
                      <Td>{event.action}</Td>
                      <Td>
                        <Mono>{event.actorId}</Mono>
                      </Td>
                      <Td>{event.targetType ? `${event.targetType}:${event.targetId ?? ""}` : "—"}</Td>
                      <Td>
                        <Badge tone={statusTone(event.result)}>{event.result}</Badge>
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        {backups !== null && files !== null && (
          <div className="mt-4">
            <Card
              title="Backups"
              actions={
                <div className="flex gap-2">
                  <ActionButton
                    label="Create backup"
                    url="/api/admin/backups"
                    body={{ action: "create" }}
                    confirm="Create and verify a backup now?"
                  />
                  <ActionButton
                    label="Prune"
                    url="/api/admin/backups"
                    body={{ action: "prune" }}
                    confirm={`Delete backups older than ${services.config.backupRetentionDays} day(s)?`}
                  />
                </div>
              }
            >
              {backups.length === 0 ? (
                <Empty>No backups have been created.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>File</Th>
                      <Th>Status</Th>
                      <Th>Size</Th>
                      <Th>Started</Th>
                      <Th>Verified</Th>
                      <Th />
                    </>
                  }
                >
                  {backups.map((backup) => (
                    <tr key={backup.id}>
                      <Td>
                        <Mono>{backup.filename}</Mono>
                      </Td>
                      <Td>
                        <Badge tone={statusTone(backup.status)}>{backup.status}</Badge>
                      </Td>
                      <Td>{formatBytes(backup.sizeBytes)}</Td>
                      <Td>{formatDate(backup.startedAt)}</Td>
                      <Td>{formatDate(backup.verifiedAt)}</Td>
                      <Td>
                        {files.some((file) => file.fileName === backup.filename) && (
                          <ActionButton
                            label="Verify"
                            url="/api/admin/backups"
                            body={{ action: "verify", fileName: backup.filename }}
                          />
                        )}
                      </Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        {jobs !== null && (
          <div className="mt-4">
            <Card title="Scheduled jobs">
              {jobs.length === 0 ? (
                <Empty>The worker has not registered any schedules yet.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Queue</Th>
                      <Th>Cron</Th>
                      <Th>Last run</Th>
                      <Th>Status</Th>
                    </>
                  }
                >
                  {jobs.map((job) => (
                    <tr key={job.id}>
                      <Td>{job.queue}</Td>
                      <Td>
                        <Mono>{job.cron}</Mono>
                      </Td>
                      <Td>{formatDate(job.lastRunAt)}</Td>
                      <Td>{job.lastStatus ?? "—"}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}
      </>
    );
  });
}
