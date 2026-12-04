import { withServices } from "@/server/route";
import { handleLogout } from "@/server/routes/auth";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleLogout(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
