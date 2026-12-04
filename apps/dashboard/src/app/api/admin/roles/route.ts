import { withServices } from "@/server/route";
import { handleListAdministrators, handleRoleAction } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListAdministrators(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleRoleAction(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
