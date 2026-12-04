import { withServices } from "@/server/route";
import { handleUpdateRule, handleDeleteRule } from "@/server/routes/moderation";

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleUpdateRule(request, deps, id));
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleDeleteRule(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
