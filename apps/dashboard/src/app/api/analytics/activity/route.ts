import { withServices } from "@/server/route";
import { handleActivity } from "@/server/routes/analytics";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleActivity(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
