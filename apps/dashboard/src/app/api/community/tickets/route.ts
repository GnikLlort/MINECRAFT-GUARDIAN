import { withServices } from "@/server/route";
import { handleListTickets } from "@/server/routes/community";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListTickets(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
