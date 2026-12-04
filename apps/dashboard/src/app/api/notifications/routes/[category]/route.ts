import { withServices } from "@/server/route";
import { handleResetRoute, handleSaveRoute } from "@/server/routes/notifications";

export async function PUT(
  request: Request,
  context: { params: Promise<{ category: string }> },
): Promise<Response> {
  const { category } = await context.params;
  return withServices((deps) => handleSaveRoute(request, deps, decodeURIComponent(category)));
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ category: string }> },
): Promise<Response> {
  const { category } = await context.params;
  return withServices((deps) => handleResetRoute(request, deps, decodeURIComponent(category)));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
