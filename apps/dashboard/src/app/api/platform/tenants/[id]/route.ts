import { handlePlatformTenant } from "@/server/routes/tenants";
import { handlePlatformTenantAction } from "@/server/routes/platform-actions";
import { withServices } from "@/server/route";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  return withServices((deps) => handlePlatformTenant(request, deps, id));
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  return withServices((deps) => handlePlatformTenantAction(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
