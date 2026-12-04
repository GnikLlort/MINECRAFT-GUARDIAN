import { withServices } from "@/server/route";
import { handleModerationAction } from "@/server/routes/moderation";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleModerationAction(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
