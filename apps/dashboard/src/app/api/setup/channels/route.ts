import { withServices } from "@/server/route";
import { handleCreateChannel } from "@/server/routes/setup";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateChannel(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
