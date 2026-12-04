import { withServices } from "@/server/route";
import { handleListRoutes } from "@/server/routes/notifications";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListRoutes(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
