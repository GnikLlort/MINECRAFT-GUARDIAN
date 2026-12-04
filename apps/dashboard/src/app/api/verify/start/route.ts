import { withServices } from "@/server/route";
import { handleVerificationStart } from "@/server/routes/verification";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleVerificationStart(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
