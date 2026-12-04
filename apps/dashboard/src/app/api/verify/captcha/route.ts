import { withServices } from "@/server/route";
import { handleVerificationCaptcha } from "@/server/routes/verification";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleVerificationCaptcha(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
