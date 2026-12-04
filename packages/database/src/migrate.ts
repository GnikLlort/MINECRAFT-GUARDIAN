import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Database } from "./client.js";

/**
 * Absolute path of the generated SQL migrations.
 *
 * The path is composed from `import.meta.url` instead of being written as
 * `new URL("../drizzle", import.meta.url)`, because bundlers treat the latter
 * as a static asset reference and fail when the directory is not a module.
 */
export function resolveMigrationsFolder(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
}

/**
 * Applies every pending migration. Drizzle records applied migrations in
 * `drizzle.__drizzle_migrations`, so the call is safe to repeat and safe to
 * run from several processes (advisory locks serialise it).
 */
export async function runMigrations(db: Database, folder = resolveMigrationsFolder()): Promise<void> {
  await migrate(db, { migrationsFolder: folder });
}
