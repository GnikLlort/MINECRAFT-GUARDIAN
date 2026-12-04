import { withServices } from "@/server/route";
import { handleCheckServer } from "@/server/routes/minecraft";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleCheckServer(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
