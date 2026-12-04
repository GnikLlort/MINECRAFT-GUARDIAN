import { withServices } from "@/server/route";
import { handleRetryDelivery } from "@/server/routes/notifications";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleRetryDelivery(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
