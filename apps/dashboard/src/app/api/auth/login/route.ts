import { withServices } from "@/server/route";
import { handleLogin } from "@/server/routes/auth";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleLogin(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
