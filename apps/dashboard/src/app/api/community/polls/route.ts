import { withServices } from "@/server/route";
import { handleCreatePoll } from "@/server/routes/community";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreatePoll(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
