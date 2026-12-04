import { withServices } from "@/server/route";
import { handleGiveawayAction } from "@/server/routes/community";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleGiveawayAction(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
