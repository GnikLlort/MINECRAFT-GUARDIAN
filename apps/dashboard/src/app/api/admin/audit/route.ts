import { withServices } from "@/server/route";
import { handleListAudit } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListAudit(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
