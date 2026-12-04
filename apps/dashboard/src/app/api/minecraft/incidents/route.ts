import { withServices } from "@/server/route";
import { handleListIncidents } from "@/server/routes/minecraft";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListIncidents(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
