import { withServices } from "@/server/route";
import { handleGetSetupOperation } from "@/server/routes/setup";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return withServices((deps) => handleGetSetupOperation(request, deps, id));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
