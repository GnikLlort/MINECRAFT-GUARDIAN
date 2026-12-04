import { withServices } from "@/server/route";
import { handleVerificationOpen } from "@/server/routes/verification";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleVerificationOpen(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
