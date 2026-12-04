import { withServices } from "@/server/route";
import { handleSystem } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleSystem(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
