import { withServices } from "@/server/route";
import { handleListRoleHistory } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListRoleHistory(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
