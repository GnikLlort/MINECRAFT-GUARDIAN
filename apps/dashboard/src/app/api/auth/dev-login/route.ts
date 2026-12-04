import { withServices } from "@/server/route";
import { handleDevLogin } from "@/server/routes/auth";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleDevLogin(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
