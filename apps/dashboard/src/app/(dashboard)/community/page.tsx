import {
  getEconomyLeaderboard,
  listGiveaways,
  listPolls,
  listShopItems,
  listTickets,
} from "@guardian/database";
import { ActionButton } from "@/components/ActionButton";
import { Badge, Card, Denied, Empty, Mono, PageHeader, Table, Td, Th, statusTone } from "@/components/ui";
import { formatDate, formatNumber } from "@/lib/format";
import { can, canAny, requirePageSession, withPageTenantScope } from "@/server/page";

export const dynamic = "force-dynamic";

export default async function CommunityPage() {
  const { services, session } = await requirePageSession("/community");
  return withPageTenantScope(session, async () => {
    const db = services.database.db;
    const viewTickets = can(session, "tickets.view");
    const viewCommunity = can(session, "community.view");
    if (!canAny(session, ["tickets.view", "community.view"])) return <Denied />;
    const manageTickets = can(session, "tickets.manage");

    const [tickets, giveaways, polls, shop, leaderboard] = await Promise.all([
      viewTickets ? listTickets(db, { page: 1, pageSize: 20 }) : Promise.resolve(null),
      viewCommunity ? listGiveaways(db, { page: 1, pageSize: 10 }) : Promise.resolve(null),
      viewCommunity ? listPolls(db, { page: 1, pageSize: 10 }) : Promise.resolve(null),
      viewCommunity ? listShopItems(db) : Promise.resolve(null),
      viewCommunity ? getEconomyLeaderboard(db, 10) : Promise.resolve(null),
    ]);

    return (
      <>
        <PageHeader title="Community" description="Tickets, giveaways, polls and the economy." />

        {tickets !== null && (
          <Card title="Tickets">
            {tickets.items.length === 0 ? (
              <Empty>No tickets.</Empty>
            ) : (
              <Table
                head={
                  <>
                    <Th>#</Th>
                    <Th>Subject</Th>
                    <Th>Type</Th>
                    <Th>Status</Th>
                    <Th>Owner</Th>
                    <Th>Opened</Th>
                    <Th />
                  </>
                }
              >
                {tickets.items.map((ticket) => (
                  <tr key={ticket.id}>
                    <Td>{ticket.number}</Td>
                    <Td className="max-w-xs truncate" title={ticket.subject}>
                      {ticket.subject}
                    </Td>
                    <Td>{ticket.type}</Td>
                    <Td>
                      <Badge tone={statusTone(ticket.status)}>{ticket.status}</Badge>
                    </Td>
                    <Td>
                      <Mono>{ticket.ownerDiscordId}</Mono>
                    </Td>
                    <Td>{formatDate(ticket.createdAt)}</Td>
                    <Td>
                      {manageTickets && (
                        <div className="flex gap-2">
                          {ticket.status === "open" && (
                            <ActionButton
                              label="Claim"
                              url={`/api/community/tickets/${ticket.id}`}
                              body={{ action: "claim" }}
                            />
                          )}
                          {(ticket.status === "open" || ticket.status === "claimed") && (
                            <ActionButton
                              label="Close"
                              url={`/api/community/tickets/${ticket.id}`}
                              body={{ action: "close", reason: "Closed from the dashboard" }}
                              confirm="Close this ticket? The transcript will be saved to the ticket record."
                            />
                          )}
                          {ticket.status === "closed" && (
                            <ActionButton
                              label="Archive"
                              variant="danger"
                              url={`/api/community/tickets/${ticket.id}`}
                              body={{ action: "archive" }}
                              confirm="Archive this ticket and delete its channel?"
                            />
                          )}
                        </div>
                      )}
                    </Td>
                  </tr>
                ))}
              </Table>
            )}
          </Card>
        )}

        {giveaways !== null && (
          <div className="mt-4">
            <Card title="Giveaways">
              {giveaways.items.length === 0 ? (
                <Empty>No giveaways.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Title</Th>
                      <Th>Prize</Th>
                      <Th>Status</Th>
                      <Th>Ends</Th>
                    </>
                  }
                >
                  {giveaways.items.map((giveaway) => (
                    <tr key={giveaway.id}>
                      <Td>{giveaway.title}</Td>
                      <Td>{giveaway.prize}</Td>
                      <Td>
                        <Badge tone={statusTone(giveaway.status)}>{giveaway.status}</Badge>
                      </Td>
                      <Td>{formatDate(giveaway.endsAt)}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        {polls !== null && (
          <div className="mt-4">
            <Card title="Polls">
              {polls.items.length === 0 ? (
                <Empty>No polls.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Question</Th>
                      <Th>Status</Th>
                      <Th>Ends</Th>
                    </>
                  }
                >
                  {polls.items.map((poll) => (
                    <tr key={poll.id}>
                      <Td>{poll.question}</Td>
                      <Td>
                        <Badge tone={statusTone(poll.status)}>{poll.status}</Badge>
                      </Td>
                      <Td>{formatDate(poll.endsAt)}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
          </div>
        )}

        {shop !== null && leaderboard !== null && (
          <div className="mt-4 grid gap-3 lg:grid-cols-2">
            <Card title="Shop">
              {shop.length === 0 ? (
                <Empty>No shop items.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Item</Th>
                      <Th>Type</Th>
                      <Th>Price</Th>
                      <Th>Stock</Th>
                    </>
                  }
                >
                  {shop.map((item) => (
                    <tr key={item.id}>
                      <Td>{item.name}</Td>
                      <Td>{item.type}</Td>
                      <Td>{formatNumber(item.price)}</Td>
                      <Td>{item.stock === null ? "∞" : formatNumber(item.stock)}</Td>
                    </tr>
                  ))}
                </Table>
              )}
            </Card>
            <Card title="Economy leaderboard">
              {leaderboard.length === 0 ? (
                <Empty>No accounts yet.</Empty>
              ) : (
                <Table
                  head={
                    <>
                      <Th>Member</Th>
                      <Th>Balance</Th>
                    </>
                  }
                >
                  {leaderboard.map((account) => (
                    <tr key={account.id}>
                      <Td>
                        <Mono>{account.discordId}</Mono>
                      </Td>
                      <Td>{formatNumber(account.balance)}</Td>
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
