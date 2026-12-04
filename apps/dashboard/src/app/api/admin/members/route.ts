import { withServices } from "@/server/route";
import { handleListMembers } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListMembers(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
