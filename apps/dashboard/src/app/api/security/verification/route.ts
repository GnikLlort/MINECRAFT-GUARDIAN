import { withServices } from "@/server/route";
import { handleReviewVerification } from "@/server/routes/security";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleReviewVerification(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
