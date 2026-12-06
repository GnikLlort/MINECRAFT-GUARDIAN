import Link from "next/link";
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
import { formatDate, formatNumber } from "@/lib/format";
import { can, intParam, requirePageSession, stringParam, withPageTenantScope } from "@/server/page";
import { categoriesByGroup, deliverySummary } from "@guardian/notifications";

export const dynamic = "force-dynamic";

const STATUSES = ["pending", "sent", "failed", "skipped"] as const;

export default async function NotificationHistoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { services, session } = await requirePageSession("/notifications/history");
  return withPageTenantScope(session, async () => {
    if (!can(session, "channels.manage")) return <Denied />;
    const params = await searchParams;
    const category = stringParam(params.category);
    const status = stringParam(params.status);
    const from = stringParam(params.from);
    const to = stringParam(params.to);
    const page = intParam(params.page, 1, 1, 1000);
    const validStatus = (STATUSES as readonly string[]).includes(status ?? "")
      ? (status as (typeof STATUSES)[number])
      : undefined;
    const parseDate = (value: string | undefined): Date | undefined => {
      if (!value) return undefined;
      const date = new Date(value);
      return Number.isNaN(date.getTime()) ? undefined : date;
    };
    const [history, summary] = await Promise.all([
      services.notifications.history({
        category,
        status: validStatus,
        from: parseDate(from),
        to: parseDate(to),
        page,
        pageSize: 25,
      }),
      services.notifications.summary(new Date(Date.now() - 7 * 86_400_000)),
    ]);
    const items = history.items.map(deliverySummary);
    const groups = categoriesByGroup();
    const pages = Math.max(1, Math.ceil(history.total / 25));
    const query = (nextPage: number): string => {
      const search = new URLSearchParams();
      if (category) search.set("category", category);
      if (validStatus) search.set("status", validStatus);
      if (from) search.set("from", from);
      if (to) search.set("to", to);
      search.set("page", String(nextPage));
      return `/notifications/history?${search.toString()}`;
    };

    return (
      <>
        <PageHeader
          title="Notification history"
          description="Every notification that was recorded, with its delivery attempts. Message content is never shown here."
        />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Stat label="Sent (7 days)" value={formatNumber(summary.sent ?? 0)} />
          <Stat label="Pending" value={formatNumber(summary.pending ?? 0)} />
          <Stat label="Failed" value={formatNumber(summary.failed ?? 0)} />
          <Stat label="Skipped" value={formatNumber(summary.skipped ?? 0)} />
        </div>

        <form
          method="get"
          className="mt-4 flex flex-wrap items-end gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4"
        >
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Category
            <select
              name="category"
              defaultValue={category ?? ""}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
            >
              <option value="">All categories</option>
              {groups.map((group) => (
                <optgroup key={group.group} label={group.label}>
                  {group.categories.map((definition) => (
                    <option key={definition.id} value={definition.id}>
                      {definition.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            Status
            <select
              name="status"
              defaultValue={validStatus ?? ""}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
            >
              <option value="">All statuses</option>
              {STATUSES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            From
            <input
              type="date"
              name="from"
              defaultValue={from ?? ""}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs text-slate-400">
            To
            <input
              type="date"
              name="to"
              defaultValue={to ?? ""}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-sm text-slate-100"
            />
          </label>
          <button
            type="submit"
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm font-medium text-slate-100 hover:bg-slate-700"
          >
            Apply filters
          </button>
          <Link href="/notifications/history" className="text-sm text-sky-400 hover:underline">
            Clear
          </Link>
        </form>

        <div className="mt-4">
          <Card title={`Deliveries (${formatNumber(history.total)})`}>
            {items.length === 0 ? (
              <Empty>No notifications match these filters.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>Created</Th>
                    <Th>Category</Th>
                    <Th>Subject</Th>
                    <Th>Channel</Th>
                    <Th>Status</Th>
                    <Th>Attempts</Th>
                    <Th>Detail</Th>
                    <Th />
                  </>
                }
              >
                {items.map((item) => (
                  <tr key={item.id}>
                    <Td>{formatDate(item.createdAt)}</Td>
                    <Td>
                      <Mono>{item.category ?? item.kind}</Mono>
                      {item.summary && <p className="text-xs text-slate-500">{item.summary}</p>}
                    </Td>
                    <Td>{item.subject ?? "—"}</Td>
                    <Td>{item.channelId ? <Mono>{item.channelId}</Mono> : "—"}</Td>
                    <Td>
                      <Badge tone={statusTone(item.status)}>{item.status}</Badge>
                    </Td>
                    <Td>
                      {item.attempts} / {item.maxAttempts}
                    </Td>
                    <Td className="max-w-xs text-xs text-slate-400">
                      {item.errorMessage ??
                        (item.sentAt
                          ? `Sent ${formatDate(item.sentAt)}`
                          : item.nextAttemptAt
                            ? `Next attempt ${formatDate(item.nextAttemptAt)}`
                            : "—")}
                    </Td>
                    <Td>
                      {(item.status === "failed" || item.status === "pending") && (
                        <ActionButton
                          label="Retry"
                          url={`/api/notifications/history/${item.id}/retry`}
                          confirm="Try to deliver this notification again?"
                        />
                      )}
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
            {pages > 1 && (
              <div className="mt-3 flex items-center gap-3 text-sm">
                {page > 1 && (
                  <Link href={query(page - 1)} className="text-sky-400 hover:underline">
                    Previous
                  </Link>
                )}
                <span className="text-slate-500">
                  Page {page} of {pages}
                </span>
                {page < pages && (
                  <Link href={query(page + 1)} className="text-sky-400 hover:underline">
                    Next
                  </Link>
                )}
              </div>
            )}
          </Card>
        </div>
      </>
    );
  });
}
