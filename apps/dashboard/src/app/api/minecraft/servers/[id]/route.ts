import { withServices } from "@/server/route";
import { handleGetServer, handleUpdateServer, handleDeleteServer } from "@/server/routes/minecraft";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleGetServer(request, deps, id));
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleUpdateServer(request, deps, id));
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleDeleteServer(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
