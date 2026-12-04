import { withServices } from "@/server/route";
import { handleGetLockdown, handleLockdown } from "@/server/routes/security";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleGetLockdown(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleLockdown(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
