import { withServices } from "@/server/route";
import { handleGetModerationConfig, handleUpdateModerationConfig } from "@/server/routes/moderation";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleGetModerationConfig(request, deps));
}

export async function PUT(request: Request): Promise<Response> {
  return withServices((deps) => handleUpdateModerationConfig(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
