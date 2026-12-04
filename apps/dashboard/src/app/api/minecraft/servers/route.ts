import { withServices } from "@/server/route";
import { handleListServers, handleCreateServer } from "@/server/routes/minecraft";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListServers(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateServer(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
