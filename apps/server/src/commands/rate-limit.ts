export interface RateLimitOptions {
  /** Burst size: how many commands a token may run back to back. */
  capacity: number;
  /** Sustained rate: tokens refilled per second. */
  refillPerSec: number;
  now?: () => number;
}

export type TakeResult = { ok: true } | { ok: false; retryAfterMs: number };

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** A simple token bucket per key (SPEC §11.4: rate limiting per token). */
export class TokenBucketLimiter {
  readonly #options: Required<RateLimitOptions>;
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: RateLimitOptions) {
    this.#options = { now: Date.now, ...options };
  }

  take(key: string, cost = 1): TakeResult {
    const { capacity, refillPerSec } = this.#options;
    const now = this.#options.now();
    const bucket = this.#buckets.get(key) ?? { tokens: capacity, updatedAt: now };
    bucket.tokens = Math.min(
      capacity,
      bucket.tokens + ((now - bucket.updatedAt) / 1000) * refillPerSec,
    );
    bucket.updatedAt = now;
    this.#buckets.set(key, bucket);
    if (this.#buckets.size > 5000) this.#prune(now);
    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: Math.ceil(((cost - bucket.tokens) / refillPerSec) * 1000) };
  }

  #prune(now: number): void {
    const { capacity, refillPerSec } = this.#options;
    for (const [key, bucket] of this.#buckets) {
      // A bucket that would be full again carries no information.
      if (bucket.tokens + ((now - bucket.updatedAt) / 1000) * refillPerSec >= capacity) {
        this.#buckets.delete(key);
      }
    }
  }
}
