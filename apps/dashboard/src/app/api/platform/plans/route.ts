import { handlePlatformPlans } from "@/server/routes/tenants";
import { withServices } from "@/server/route";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handlePlatformPlans(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
