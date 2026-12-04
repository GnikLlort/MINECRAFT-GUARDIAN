import { withServices } from "@/server/route";
import { handleListWarnings, handleRemoveWarning } from "@/server/routes/moderation";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListWarnings(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleRemoveWarning(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
