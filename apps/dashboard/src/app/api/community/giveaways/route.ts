import { withServices } from "@/server/route";
import { handleListGiveaways, handleCreateGiveaway } from "@/server/routes/community";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListGiveaways(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateGiveaway(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
