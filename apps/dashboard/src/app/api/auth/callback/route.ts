import { withServices } from "@/server/route";
import { handleCallback } from "@/server/routes/auth";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleCallback(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
