import { withServices } from "@/server/route";
import { handleVerificationSession } from "@/server/routes/verification";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleVerificationSession(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
