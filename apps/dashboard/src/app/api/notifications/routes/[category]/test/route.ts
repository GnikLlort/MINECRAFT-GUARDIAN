import { withServices } from "@/server/route";
import { handleTestRoute } from "@/server/routes/notifications";

export async function POST(
  request: Request,
  context: { params: Promise<{ category: string }> },
): Promise<Response> {
  const { category } = await context.params;
  return withServices((deps) => handleTestRoute(request, deps, decodeURIComponent(category)));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
