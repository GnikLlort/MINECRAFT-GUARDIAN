import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool, type PoolConfig } from "pg";
import * as schema from "./schema/index.js";
import { createTenantAssertion, type ContextRole } from "./tenant-assertion.js";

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
  /** HMAC key known to this trusted server process, never to its SQL login. */
  tenantContextSecret?: string | Buffer;
  /** Must match the PostgreSQL session_user configured for this pool. */
  tenantContextRole?: ContextRole;
  tenantContextKeyId?: string;
  /** Reserved for the one-shot migrator connection. Runtime handles must omit it. */
  sessionRole?: "guardian_schema_owner";
}

export interface DatabaseHandle {
  db: Database;
  pool: Pool;
  /** Runs `SELECT 1` and returns the round-trip time in milliseconds. */
  ping(): Promise<number>;
  close(): Promise<void>;
}

function queryText(query: unknown): string {
  return typeof query === "string"
    ? query
    : typeof query === "object" && query !== null && "text" in query
      ? String((query as { text: unknown }).text)
      : "";
}

function transactionCommand(text: string): "begin" | "end" | null {
  const command = text.trim().replace(/;$/, "").toLowerCase();
  if (/^(begin|start transaction)(\s|$)/.test(command)) return "begin";
  if (/^(commit|rollback)(\s|$)/.test(command)) return "end";
  return null;
}

/** Installs transaction-local signed context on every scoped query using this pool. */
function installTenantContext(pool: Pool, options: DatabaseOptions): void {
  if (!options.tenantContextSecret || !options.tenantContextRole) return;
  const signing = {
    secret: options.tenantContextSecret,
    databaseRole: options.tenantContextRole,
    ttlSeconds: 30,
    keyId: options.tenantContextKeyId ?? "current",
  } as const;
  const clients = new WeakSet<object>();
  pool.on("connect", (client) => {
    if (clients.has(client)) return;
    clients.add(client);
    const rawQuery = client.query.bind(client);
    let inTransaction = false;
    let pendingContextError: unknown = null;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const callback =
        typeof args[args.length - 1] === "function" ? (args.pop() as (...values: unknown[]) => void) : null;
      const text = queryText(args[0]);
      const command = transactionCommand(text);
      const execute = async (): Promise<unknown> => {
        if (command === "begin") {
          const result = await (rawQuery as (...values: unknown[]) => Promise<unknown>)(...args);
          inTransaction = true;
          const assertion = createTenantAssertion(signing);
          if (assertion) {
            try {
              await (rawQuery as (...values: unknown[]) => Promise<unknown>)(
                "SELECT guardian_private.establish_context($1)",
                [assertion],
              );
            } catch (error) {
              // Drizzle issues BEGIN before its try/finally block. Defer the
              // context failure to the next statement so its own rollback and
              // connection-release path always runs.
              pendingContextError = error;
            }
          }
          return result;
        }
        if (pendingContextError) {
          const error = pendingContextError;
          pendingContextError = null;
          if (command === "end") await (rawQuery as (...values: unknown[]) => Promise<unknown>)("ROLLBACK");
          throw error;
        }
        const result = await (rawQuery as (...values: unknown[]) => Promise<unknown>)(...args);
        if (command === "end") {
          inTransaction = false;
          pendingContextError = null;
        }
        return result;
      };
      // Unscoped pool queries use the database's fail-closed RLS behavior. All
      // scoped transactions install the signed assertion immediately after BEGIN.
      if (!callback) return execute();
      void execute().then(
        (result) => callback(null, result),
        (error) => callback(error),
      );
      return undefined;
    };
    // Prevent an unused state variable from concealing an accidental future
    // session-level context implementation. The transaction state is exposed
    // for diagnostics in tests only.
    void inTransaction;
  });

  const rawPoolQuery = pool.query.bind(pool);
  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const text = queryText(args[0]);
    const callback =
      typeof args[args.length - 1] === "function" ? (args.pop() as (...values: unknown[]) => void) : null;
    const hasScope = Boolean(createTenantAssertion(signing));
    if (!hasScope || transactionCommand(text)) {
      const result = (rawPoolQuery as (...values: unknown[]) => unknown)(args[0], ...args.slice(1));
      if (callback && result && typeof (result as Promise<unknown>).then === "function") {
        void (result as Promise<unknown>).then(
          (value) => callback(null, value),
          (error) => callback(error),
        );
        return undefined;
      }
      return result;
    }
    const query = args[0];
    const rest = args.slice(1);
    const run = async (): Promise<unknown> => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(query as never, ...(rest as never[]));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    };
    if (callback) {
      void run().then(
        (value) => callback(null, value),
        (error) => callback(error),
      );
      return undefined;
    }
    return run();
  };
}

export function createDatabase(options: DatabaseOptions): DatabaseHandle {
  const config: PoolConfig = {
    connectionString: options.connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    idleTimeoutMillis: options.idleTimeoutMs ?? 30_000,
    application_name: options.applicationName ?? "minecraft-guardian",
    ...(options.sessionRole ? { options: `-c role=${options.sessionRole}` } : {}),
  };
  const pool = new Pool(config);
  installTenantContext(pool, options);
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
