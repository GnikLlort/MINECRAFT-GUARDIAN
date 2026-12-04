import { withServices } from "@/server/route";
import { handleEconomy, handleEconomyAdjust } from "@/server/routes/community";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleEconomy(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleEconomyAdjust(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
