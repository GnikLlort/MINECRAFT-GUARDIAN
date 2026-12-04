import { withServices } from "@/server/route";
import { handleListQuarantine, handleReleaseQuarantine } from "@/server/routes/security";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListQuarantine(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleReleaseQuarantine(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
