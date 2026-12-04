import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Database } from "../client.js";
import { appSettings } from "../schema/core.js";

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
 */
export class SettingsRepository {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly db: Database,
    private readonly ttlMs = 5_000,
  ) {}

  /** Returns the validated value for `key`, or `fallback` when unset or invalid. */
  async get<T>(key: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
    const now = Date.now();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > now) {
      const parsed = schema.safeParse(cached.value);
      return parsed.success ? parsed.data : fallback;
    }
    const row = await this.db.query.appSettings.findFirst({ where: eq(appSettings.key, key) });
    const raw = row?.value;
    this.cache.set(key, { value: raw, expiresAt: now + this.ttlMs });
    if (raw === undefined) return fallback;
    const parsed = schema.safeParse(raw);
    // A stored value that no longer matches the schema (for example after a
    // schema change) falls back instead of crashing the caller.
    return parsed.success ? parsed.data : fallback;
  }

  /** Returns the raw stored value, bypassing validation and cache. */
  async getRaw(key: string): Promise<unknown | undefined> {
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
    this.cache.set(key, { value: parsed, expiresAt: Date.now() + this.ttlMs });
    return parsed;
  }

  invalidate(key?: string): void {
    if (key) this.cache.delete(key);
    else this.cache.clear();
  }
}
