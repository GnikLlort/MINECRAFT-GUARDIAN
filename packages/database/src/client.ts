import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "./schema/index.js";

export type Database = NodePgDatabase<typeof schema>;

/** The transaction object handed to `db.transaction(async (tx) => ...)`. */
export type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Anything that can run queries: the pool-backed database or a transaction. */
export type DbExecutor = Database | DbTransaction;

export interface DatabaseOptions {
  connectionString: string;
  /** Maximum pooled connections. Keep the total across apps below the server limit. */
  max?: number;
  applicationName?: string;
  connectionTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface DatabaseHandle {
  db: Database;
  pool: Pool;
  /** Runs `SELECT 1` and returns the round-trip time in milliseconds. */
  ping(): Promise<number>;
  close(): Promise<void>;
}

export function createDatabase(options: DatabaseOptions): DatabaseHandle {
  const config: PoolConfig = {
    connectionString: options.connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
    application_name: options.applicationName ?? "minecraft-guardian",
  };
  const pool = new Pool(config);
  // An idle client error (for example a database restart) must not crash the
  // process; the next query re-establishes the connection.
  pool.on("error", (error) => {
    console.error(JSON.stringify({ level: "error", msg: "idle database client error", err: String(error) }));
  });

  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    async ping(): Promise<number> {
      const started = performance.now();
      await pool.query("SELECT 1");
      return Math.round(performance.now() - started);
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

interface GlobalWithDb {
  __guardianDb?: DatabaseHandle;
}

/**
 * Process-wide database handle. Next.js reloads modules in development, so
 * the handle is cached on `globalThis` to avoid leaking pools.
 */
export function getDatabase(options: DatabaseOptions): DatabaseHandle {
  const globalRef = globalThis as unknown as GlobalWithDb;
  if (!globalRef.__guardianDb) {
    globalRef.__guardianDb = createDatabase(options);
  }
  return globalRef.__guardianDb;
}

/**
 * Runs `fn` inside a transaction. `isolationLevel` defaults to
 * `read committed`; use `serializable` for money-like invariants.
 */
export async function withTransaction<T>(
  db: Database,
  fn: (tx: DbTransaction) => Promise<T>,
  options: { isolationLevel?: "read committed" | "repeatable read" | "serializable" } = {},
): Promise<T> {
  return db.transaction(fn, { isolationLevel: options.isolationLevel ?? "read committed" });
}
