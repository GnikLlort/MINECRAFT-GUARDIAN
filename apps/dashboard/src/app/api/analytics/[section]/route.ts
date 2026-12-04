import { withServices } from "@/server/route";
import { handleAnalytics } from "@/server/routes/analytics";

export async function GET(
  request: Request,
  context: { params: Promise<{ section: string }> },
): Promise<Response> {
  const { section } = await context.params;
  return withServices((deps) => handleAnalytics(request, deps, section));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
