import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Database } from "./client.js";

/** Absolute path of the generated SQL migrations. */
export function resolveMigrationsFolder(): string {
  return fileURLToPath(new URL("../drizzle", import.meta.url));
}

/**
 * Applies every pending migration. Drizzle records applied migrations in
 * `drizzle.__drizzle_migrations`, so the call is safe to repeat and safe to
 * run from several processes (advisory locks serialise it).
 */
export async function runMigrations(db: Database, folder = resolveMigrationsFolder()): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
}
