import { AppError } from "./errors.js";

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class TimeoutError extends AppError {
  constructor(message = "Operation timed out") {
    super("UNAVAILABLE", message, { expose: true });
    this.name = "TimeoutError";
  }
}

/** Rejects with TimeoutError if `promise` does not settle within `ms`. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, message?: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(message ?? `Operation timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface RetryOptions {
  retries: number;
  baseDelayMs: number;
  maxDelayMs?: number;
  factor?: number;
  jitter?: boolean;
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  onRetry?: (error: unknown, attempt: number, delayMs: number) => void;
}

export function backoffDelay(attempt: number, baseDelayMs: number, maxDelayMs = 30_000, factor = 2, jitter = true): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(factor, Math.max(0, attempt - 1)));
  if (!jitter) return exponential;
  // Full jitter: uniform in [exponential/2, exponential]
  return Math.floor(exponential / 2 + Math.random() * (exponential / 2));
}

/** Retries an operation with exponential backoff. `attempt` starts at 1. */
export async function retry<T>(operation: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= options.retries + 1; attempt++) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt > options.retries) break;
      if (options.shouldRetry && !options.shouldRetry(error, attempt)) break;
      const delay = backoffDelay(attempt, options.baseDelayMs, options.maxDelayMs, options.factor, options.jitter);
      options.onRetry?.(error, attempt, delay);
      await sleep(delay);
    }
  }
  throw lastError;
}

/**
 * Maps over items with bounded concurrency, preserving input order in the
 * result. Rejections are collected and thrown as an AggregateError after all
 * items settled, so one failure does not cancel in-flight work silently.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (concurrency < 1) throw new RangeError("concurrency must be >= 1");
  const results = new Array<R>(items.length);
  const errors: unknown[] = [];
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      const item = items[index] as T;
      try {
        results[index] = await worker(item, index);
      } catch (error) {
        errors.push(error);
      }
    }
  });
  await Promise.all(runners);
  if (errors.length > 0) throw new AggregateError(errors, `${errors.length} of ${items.length} operations failed`);
  return results;
}
