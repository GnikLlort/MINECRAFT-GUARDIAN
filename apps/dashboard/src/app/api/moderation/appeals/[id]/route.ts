import { withServices } from "@/server/route";
import { handleReviewAppeal } from "@/server/routes/moderation";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleReviewAppeal(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
