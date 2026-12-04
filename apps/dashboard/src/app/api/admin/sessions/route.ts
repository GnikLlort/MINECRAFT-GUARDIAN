import { withServices } from "@/server/route";
import { handleListSessions, handleRevokeSessions } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListSessions(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleRevokeSessions(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
