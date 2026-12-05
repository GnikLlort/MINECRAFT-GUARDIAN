import { AsyncLocalStorage } from "node:async_hooks";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "./client.js";

/**
 * The tenant a unit of work belongs to.
 *
 * Every request, bot event and background job runs inside exactly one tenant
 * scope. Repository helpers resolve the scope through this module, so a query
 * that forgets to set the scope fails closed instead of returning (or writing)
 * another tenant's data.
 *
 * Two escapes exist and both are explicit:
 *   - `runWithTenant(tenantId, fn)` for normal tenant work;
 *   - `runWithPlatformScope(fn)` for platform administration and the few system
 *     queries that must span tenants (due-server dispatch, retention jobs).
 */
export interface TenantActor {
  id: string;
  /** Dashboard session UUID; mandatory in production for human principals. */
  sessionId?: string;
  type: "discord" | "service" | "platform";
  purpose: "user" | "bot" | "worker" | "platform";
}

export interface TenantScopeState {
  tenantId: string | null;
  /** Discord guild id of the tenant; avoids a lookup in Discord-facing call sites. */
  guildId: string | null;
  /** Server-authenticated principal used only to mint a short-lived DB assertion. */
  actor: TenantActor | null;
  platform: boolean;
}

const storage = new AsyncLocalStorage<TenantScopeState>();

export class TenantContextError extends Error {
  readonly code = "TENANT_CONTEXT_REQUIRED";

  constructor(message = "No tenant scope is active for this database operation") {
    super(message);
    this.name = "TenantContextError";
  }
}

export class TenantScopeMismatchError extends Error {
  readonly code = "TENANT_SCOPE_MISMATCH";

  constructor(message = "The active tenant scope does not match the requested tenant") {
    super(message);
    this.name = "TenantScopeMismatchError";
  }
}

/** Runs `fn` in the scope of one tenant. Nested scopes are rejected. */
export function runWithTenant<T>(
  scope: string | { tenantId: string; guildId?: string | null; actor?: TenantActor },
  fn: () => T,
): T {
  const tenantId = typeof scope === "string" ? scope : scope.tenantId;
  const guildId = typeof scope === "string" ? null : (scope.guildId ?? null);
  const actor = typeof scope === "string" ? null : (scope.actor ?? null);
  if (!tenantId) throw new TenantContextError("A tenant id is required");
  const current = storage.getStore();
  if (current?.tenantId === tenantId) {
    if (current.guildId && guildId && current.guildId !== guildId) {
      throw new TenantScopeMismatchError("The active guild does not match the requested tenant scope");
    }
    // A nested operation can supply the guild that an outer tenant-only scope
    // omitted, but cannot change an already-bound guild.
    return storage.run(
      {
        ...current,
        guildId: current.guildId ?? guildId,
        // A verified platform scope may bind a fresh platform actor to one
        // tenant; ordinary tenant scopes remain non-escalatable.
        actor: current.platform ? (actor ?? current.actor) : (current.actor ?? actor),
      },
      fn,
    );
  }
  if (current && !current.platform) {
    throw new TenantScopeMismatchError(
      "A tenant-scoped operation cannot start another tenant's scope in the same context",
    );
  }
  return storage.run(
    {
      tenantId,
      guildId,
      actor: current?.platform ? (actor ?? current.actor) : (current?.actor ?? actor),
      platform: false,
    },
    fn,
  );
}

/** Runs `fn` with permission to query across tenants. Never used for requests. */
export function runWithPlatformScope<T>(fn: () => T): T {
  if (storage.getStore()?.platform) return fn();
  const current = storage.getStore();
  return storage.run({ tenantId: null, guildId: null, actor: current?.actor ?? null, platform: true }, fn);
}

/**
 * Binds the current async execution chain to a tenant without a callback.
 *
 * Used by React Server Components, where the session and the page body are
 * separate synchronous steps. Route handlers and jobs use `runWithTenant`
 * instead, which cannot leak past the callback.
 */
export function enterTenantScope(scope: {
  tenantId: string;
  guildId?: string | null;
  actor?: TenantActor;
}): void {
  storage.enterWith({
    tenantId: scope.tenantId,
    guildId: scope.guildId ?? null,
    actor: scope.actor ?? storage.getStore()?.actor ?? null,
    platform: false,
  });
}

export function getTenantScope(): TenantScopeState | undefined {
  return storage.getStore();
}

/** The active tenant id, when one is set. Does not fall back to anything. */
export function currentTenantId(): string | null {
  return storage.getStore()?.tenantId ?? null;
}

/** The Discord guild id of the active tenant, when known. */
export function currentGuildId(): string | null {
  return storage.getStore()?.guildId ?? null;
}

export function isPlatformScope(): boolean {
  return storage.getStore()?.platform === true;
}

/** Asserts that the active scope is either this tenant or platform-wide. */
export function assertTenantScope(tenantId: string): void {
  const state = storage.getStore();
  if (state?.platform) return;
  if (state?.tenantId !== tenantId) throw new TenantScopeMismatchError();
}

interface CachedSingleTenant {
  tenantId: string | null;
  expiresAt: number;
  pending: Promise<string | null> | null;
}

const singleTenantCache = new Map<DbExecutor, CachedSingleTenant>();
const SINGLE_TENANT_TTL_MS = 5_000;

/** Clears the single-tenant fallback cache; called when tenants are added. */
export function invalidateTenantScopeCache(): void {
  singleTenantCache.clear();
}

async function resolveSingleTenant(db: DbExecutor): Promise<string | null> {
  const cached = singleTenantCache.get(db);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    if (cached.pending) return cached.pending;
    return cached.tenantId;
  }
  const entry: CachedSingleTenant = { tenantId: null, expiresAt: now + SINGLE_TENANT_TTL_MS, pending: null };
  entry.pending = (async () => {
    // Exactly one live tenant is the compatible single-guild deployment (and
    // the shape every existing test uses). With zero or several tenants an
    // unscoped query is ambiguous and must fail.
    const result = await db.execute<{ id: string }>(
      sql`SELECT id::text AS id FROM tenants WHERE status <> 'deleted' AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 2`,
    );
    const rows = (result as unknown as { rows: { id: string }[] }).rows ?? [];
    return rows.length === 1 ? (rows[0]?.id ?? null) : null;
  })();
  singleTenantCache.set(db, entry);
  const resolved = await entry.pending;
  entry.tenantId = resolved;
  entry.pending = null;
  entry.expiresAt = Date.now() + SINGLE_TENANT_TTL_MS;
  if (singleTenantCache.get(db) === entry) singleTenantCache.set(db, entry);
  return resolved;
}

/**
 * Resolves the tenant every tenant-owned query must use.
 *
 * In order: the explicit async scope, then the unambiguous single-tenant
 * fallback (a legacy single-guild deployment or a test database with one
 * tenant). Anything else throws, so there is no "forgot the filter" path.
 */
export async function requireTenantId(db: DbExecutor): Promise<string> {
  const state = storage.getStore();
  if (state?.tenantId) return state.tenantId;
  if (state?.platform) {
    throw new TenantContextError(
      "This operation is tenant-scoped; call it inside runWithTenant() rather than the platform scope",
    );
  }
  const fallback = await resolveSingleTenant(db);
  if (!fallback) throw new TenantContextError();
  return fallback;
}

/** True when the caller explicitly asked to span tenants. */
export function isCrossTenantOperation(): boolean {
  return storage.getStore()?.platform === true;
}
