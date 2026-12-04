import { withServices } from "@/server/route";
import { handleCreateShopItem } from "@/server/routes/community";

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleCreateShopItem(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
