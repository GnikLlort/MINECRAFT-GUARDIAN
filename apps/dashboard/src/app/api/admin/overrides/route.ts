import { withServices } from "@/server/route";
import { handleOverrideAction } from "@/server/routes/admin";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleOverrideAction(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
