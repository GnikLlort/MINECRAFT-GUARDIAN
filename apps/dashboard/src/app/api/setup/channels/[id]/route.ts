import { withServices } from "@/server/route";
import { handleRenameChannel } from "@/server/routes/setup";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleRenameChannel(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
