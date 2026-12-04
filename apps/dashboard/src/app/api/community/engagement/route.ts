import { withServices } from "@/server/route";
import { handleEngagement } from "@/server/routes/community";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleEngagement(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
