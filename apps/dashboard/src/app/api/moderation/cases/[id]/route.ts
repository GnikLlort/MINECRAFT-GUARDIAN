import { withServices } from "@/server/route";
import { handleGetCase, handleEditCase, handleDeleteCase } from "@/server/routes/moderation";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleGetCase(request, deps, id));
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleEditCase(request, deps, id));
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleDeleteCase(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
