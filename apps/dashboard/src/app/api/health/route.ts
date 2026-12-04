import { withServices } from "@/server/route";
import { handleHealth } from "@/server/routes/health";

export async function GET(): Promise<Response> {
  return withServices(handleHealth);
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
