export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Epoch milliseconds at which the window resets. */
  resetAt: number;
}

/**
 * In-memory sliding-window rate limiter.
 *
 * Suitable for a single dashboard/worker process. If the dashboard is scaled
 * to more than one instance, replace this with a shared store; the interface
 * is intentionally small.
 */
export class SlidingWindowRateLimiter {
  private readonly windows = new Map<string, number[]>();
  private operations = 0;

  constructor(
    private readonly windowMs: number,
    private readonly maxRequests: number,
    private readonly maxKeys = 20_000,
  ) {
    if (windowMs <= 0 || maxRequests <= 0) throw new RangeError("windowMs and maxRequests must be positive");
  }

  consume(key: string, nowMs = Date.now()): RateLimitResult {
    const windowStart = nowMs - this.windowMs;
    const existing = this.windows.get(key);
    const timestamps = existing ? existing.filter((t) => t > windowStart) : [];

    if (timestamps.length >= this.maxRequests) {
      this.windows.set(key, timestamps);
      const oldest = timestamps[0] ?? nowMs;
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        resetAt: oldest + this.windowMs,
      };
    }

    timestamps.push(nowMs);
    this.windows.set(key, timestamps);
    if (++this.operations % 500 === 0) this.sweep(nowMs);
    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: this.maxRequests - timestamps.length,
      resetAt: (timestamps[0] ?? nowMs) + this.windowMs,
    };
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  clear(): void {
    this.windows.clear();
  }

  private sweep(nowMs: number): void {
    const windowStart = nowMs - this.windowMs;
    for (const [key, timestamps] of this.windows) {
      if (timestamps.every((t) => t <= windowStart)) this.windows.delete(key);
    }
    // Hard bound on memory even if every key is still active.
    if (this.windows.size > this.maxKeys) {
      const excess = this.windows.size - this.maxKeys;
      let removed = 0;
      for (const key of this.windows.keys()) {
        this.windows.delete(key);
        if (++removed >= excess) break;
      }
    }
  }
}
