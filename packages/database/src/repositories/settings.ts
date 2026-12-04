import { and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Database } from "../client.js";
import { appSettings } from "../schema/core.js";
import { isLegacySingleTenant } from "./tenants.js";
import { tenantSettings } from "../schema/tenant.js";
import { currentTenantId, isPlatformScope } from "../tenant-scope.js";

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * Key/value settings with a short in-process cache.
 *
 * Each domain package owns the Zod schema for its keys and passes it here, so
 * stored configuration is always validated at the domain boundary. The cache
 * TTL (default 5 seconds) is the cross-process propagation delay for changes
 * made in the dashboard.
 *
 * Configuration is tenant-scoped when a tenant is active (explicitly through
 * the constructor or through the request/job tenant scope). `app_settings`
 * keeps only platform-wide values, so a guild change can never leak into
 * another guild.
 */
export class SettingsRepository {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly db: Database,
    private readonly ttlMs = 5_000,
    private readonly fixedTenantId?: string | null,
  ) {}

  /** The tenant this repository is bound to (explicit or ambient). */
  private resolveTenantId(): string | null {
    if (this.fixedTenantId !== undefined) return this.fixedTenantId;
    if (isPlatformScope()) return null;
    return currentTenantId();
  }

  private cacheKey(tenantId: string | null, key: string): string {
    return `${tenantId ?? "platform"}:${key}`;
  }

  /** Returns the validated value for `key`, or `fallback` when unset or invalid. */
  async get<T>(key: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
    const tenantId = this.resolveTenantId();
    const cacheKey = this.cacheKey(tenantId, key);
    const now = Date.now();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      const parsed = schema.safeParse(cached.value);
      return parsed.success ? parsed.data : fallback;
    }
    const raw = await this.read(tenantId, key);
    this.cache.set(cacheKey, { value: raw, expiresAt: now + this.ttlMs });
    if (raw === undefined) return fallback;
    const parsed = schema.safeParse(raw);
    // A stored value that no longer matches the schema (for example after a
    // schema change) falls back instead of crashing the caller.
    return parsed.success ? parsed.data : fallback;
  }

  /** Returns the raw stored value, bypassing validation and cache. */
  async getRaw(key: string): Promise<unknown | undefined> {
    return this.read(this.resolveTenantId(), key);
  }

  private async read(tenantId: string | null, key: string): Promise<unknown | undefined> {
    if (tenantId) {
      const row = await this.db.query.tenantSettings.findFirst({
        where: and(eq(tenantSettings.tenantId, tenantId), eq(tenantSettings.key, key)),
      });
      if (row !== undefined) return row.value;
      // Legacy single-guild installations stored every value in app_settings.
      // Migration 0004 copies them into tenant_settings; this fallback keeps an
      // un-migrated installation (and its tests) working. With two or more
      // tenants the fallback is disabled.
      if (await isLegacySingleTenant(this.db)) {
        const legacy = await this.db.query.appSettings.findFirst({ where: eq(appSettings.key, key) });
        return legacy?.value;
      }
      return undefined;
    }
    const row = await this.db.query.appSettings.findFirst({ where: eq(appSettings.key, key) });
    return row?.value;
  }

  /**
   * Validates and stores a value, bumping the version for change tracking.
   * The value may be a partial input: missing fields are filled by the
   * schema's defaults.
   */
  async set<S extends z.ZodType>(key: string, value: z.input<S>, schema: S, actorId: string): Promise<z.output<S>> {
    const parsed = schema.parse(value);
    const tenantId = this.resolveTenantId();
    if (tenantId) {
      await this.db
        .insert(tenantSettings)
        .values({ tenantId, key, value: parsed, updatedBy: actorId, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: [tenantSettings.tenantId, tenantSettings.key],
          set: {
            value: parsed,
            updatedBy: actorId,
            updatedAt: new Date(),
            version: sql`${tenantSettings.version} + 1`,
          },
        });
    } else {
      await this.db
        .insert(appSettings)
        .values({ key, value: parsed, updatedBy: actorId, updatedAt: new Date() })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: {
            value: parsed,
            updatedBy: actorId,
            updatedAt: new Date(),
            version: sql`${appSettings.version} + 1`,
          },
        });
    }
    this.cache.set(this.cacheKey(tenantId, key), { value: parsed, expiresAt: Date.now() + this.ttlMs });
    return parsed;
  }

  invalidate(key?: string): void {
    if (key) {
      for (const cacheKey of this.cache.keys()) {
        if (cacheKey.endsWith(`:${key}`)) this.cache.delete(cacheKey);
      }
      return;
    }
    this.cache.clear();
  }
}
