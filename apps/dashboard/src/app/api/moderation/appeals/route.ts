import { withServices } from "@/server/route";
import { handleListAppeals } from "@/server/routes/moderation";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListAppeals(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
