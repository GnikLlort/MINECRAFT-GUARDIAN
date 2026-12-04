import { withServices } from "@/server/route";
import { handleCreateSetupDraft } from "@/server/routes/setup";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateSetupDraft(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
