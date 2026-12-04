import { withServices } from "@/server/route";
import { handleListCases } from "@/server/routes/moderation";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListCases(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
