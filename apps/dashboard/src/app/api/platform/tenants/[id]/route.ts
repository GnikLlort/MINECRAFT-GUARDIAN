import { handlePlatformTenant } from "@/server/routes/tenants";
import { withServices } from "@/server/route";

/**
 * `GET /api/platform/tenants/[id]` — read-only monitoring of one tenant.
 *
 * The console deliberately has no PATCH or DELETE: a platform owner observes
 * every server, and never suspends, re-plans or purges one from the product.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  return withServices((deps) => handlePlatformTenant(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
