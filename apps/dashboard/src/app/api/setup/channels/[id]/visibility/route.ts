import { withServices } from "@/server/route";
import { handleSetChannelVisibility } from "@/server/routes/setup";

export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleSetChannelVisibility(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
