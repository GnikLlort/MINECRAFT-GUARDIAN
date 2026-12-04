import { withServices } from "@/server/route";
import { handleListBackups, handleBackupAction } from "@/server/routes/admin";

export async function GET(request: Request): Promise<Response> {
  return withServices((deps) => handleListBackups(request, deps));
}

export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleBackupAction(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
