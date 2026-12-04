import { withServices } from "@/server/route";
import { handleListRules, handleCreateRule } from "@/server/routes/moderation";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListRules(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateRule(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
