import { sql } from "drizzle-orm";
import { guard, isResponse, json } from "@/server/http";
import { withServices } from "@/server/route";

/**
 * GET /api/platform/jobs — pg-boss queue health for the platform console.
 * Counts only: job payloads may contain tenant data and are never returned.
 */
export async function GET(request: Request): Promise<Response> {
  return withServices(async (deps) => {
    const guarded = await guard(request, deps, { platformOnly: true, tenantOptional: true });
    if (isResponse(guarded)) return guarded;
    const db = deps.services.database.db;
    try {
      const result = await db.execute<{ state: string; count: string; oldest: string | null }>(sql`
        SELECT state, count(*)::text AS count,
               min(created_on)::text AS oldest
        FROM pgboss.job
        GROUP BY state
        ORDER BY state
      `);
      const rows = (result as unknown as { rows: { state: string; count: string; oldest: string | null }[] }).rows ?? [];
      return json({
        available: true,
        queues: rows.map((row) => ({ state: row.state, count: Number(row.count), oldest: row.oldest })),
      });
    } catch {
      // pg-boss may not have created its schema yet on a fresh install.
      return json({ available: false, queues: [] });
    }
  });
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
