import { withServices } from "@/server/route";
import { handleListSecurityEvents } from "@/server/routes/security";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListSecurityEvents(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
