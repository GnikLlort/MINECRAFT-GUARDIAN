import { withServices } from "@/server/route";
import { handleGetTicket, handleTicketAction } from "@/server/routes/community";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleGetTicket(request, deps, id));
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleTicketAction(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
