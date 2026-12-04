import { withServices } from "@/server/route";
import { handleGetSecurityConfig, handleUpdateSecurityConfig } from "@/server/routes/security";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleGetSecurityConfig(request, deps));
}

export async function PUT(request: Request): Promise<Response> {
  return withServices((deps) => handleUpdateSecurityConfig(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
