import { withServices } from "@/server/route";
import { handleListHistory } from "@/server/routes/notifications";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListHistory(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
