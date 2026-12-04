import { withServices } from "@/server/route";
import { handleListRaids } from "@/server/routes/security";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListRaids(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
