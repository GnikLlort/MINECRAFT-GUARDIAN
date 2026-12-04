import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { inject } from "vitest";
import { createDatabase, type DatabaseHandle } from "@guardian/database";

export interface TestDatabase {
  name: string;
  url: string;
  handle: DatabaseHandle;
  /** Removes every row from the public schema and restarts sequences. */
  reset(): Promise<void>;
  /** Drops the database. Call from `afterAll`. */
  stop(): Promise<void>;
}

const TEMPLATE_DB = "guardian_template";

/**
 * Creates an isolated database from the migrated template and returns a
 * pool-backed handle for it.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUrl = inject("pgAdminUrl");
  const name = `guardian_test_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  const url = adminUrl.replace(/\/postgres$/, `/${name}`);
  const handle = createDatabase({ connectionString: url, max: 8, applicationName: "guardian-test" });
  return {
    name,
    url,
    handle,
    async reset(): Promise<void> {
      await handle.pool.query(`
        DO $$
        DECLARE
          statements CURSOR FOR
            SELECT tablename FROM pg_tables WHERE schemaname = 'public';
        BEGIN
          FOR stmt IN statements LOOP
            EXECUTE 'TRUNCATE TABLE public.' || quote_ident(stmt.tablename) || ' RESTART IDENTITY CASCADE';
          END LOOP;
        END $$;
      `);
    },
    async stop(): Promise<void> {
      await handle.close();
      const dropper = new Client({ connectionString: adminUrl });
      await dropper.connect();
      try {
        await dropper.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    },
  };
}
