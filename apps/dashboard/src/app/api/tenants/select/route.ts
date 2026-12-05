import { handleTenantSelect } from "@/server/routes/tenant-select";
import { withServices } from "@/server/route";

/** Switch server using an authenticated, origin-checked and CSRF-protected form. */
export async function POST(request: Request): Promise<Response> {
  return withServices((deps) => handleTenantSelect(request, deps));
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
