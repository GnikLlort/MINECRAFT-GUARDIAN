import { withServices } from "@/server/route";
import { handleSetupPlan } from "@/server/routes/setup";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleSetupPlan(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
