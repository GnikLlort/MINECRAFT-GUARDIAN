import { withServices } from "@/server/route";
import { handleCreateMaintenance } from "@/server/routes/minecraft";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleCreateMaintenance(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
