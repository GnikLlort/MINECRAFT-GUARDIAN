import { handleTenantMemberAction, handleListTenantMembers } from "@/server/routes/tenants";
import { withServices } from "@/server/route";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListTenantMembers(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleTenantMemberAction(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
