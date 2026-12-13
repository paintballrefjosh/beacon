import { BeaconError } from '@beacon/core';

export interface ThrottleOptions {
  /** Consecutive failures allowed before locking out. */
  threshold: number;
  /** First lockout, in ms; doubles with each further failure. */
  baseDelayMs: number;
  /** Longest lockout, in ms. */
  maxDelayMs: number;
  /** A key with no failures for this long starts fresh. */
  forgetAfterMs: number;
  now?: () => number;
}

interface Entry {
  failures: number;
  lockedUntil: number;
  lastFailure: number;
}

/**
 * Exponential backoff for repeated failures (SPEC §14), in memory: a restart clears it, which is
 * acceptable for a LAN service. After `threshold` consecutive failures a key is locked out for
 * `baseDelayMs`, doubling with every further failure up to `maxDelayMs`.
 */
export class FailureThrottle {
  readonly #options: Required<ThrottleOptions>;
  readonly #entries = new Map<string, Entry>();
  /** Attempts being verified right now, per key (see {@link begin}). */
  readonly #pending = new Map<string, number>();

  constructor(options: ThrottleOptions) {
    this.#options = { now: Date.now, ...options };
  }

  /** Throw `RATE_LIMITED` if `key` is currently locked out. */
  check(key: string): void {
    const entry = this.#live(key);
    if (!entry) return;
    const remaining = entry.lockedUntil - this.#options.now();
    if (remaining > 0) {
      const retryAfterSec = Math.ceil(remaining / 1000);
      throw BeaconError.rateLimited('Too many failed attempts. Try again later.', {
        retryAfterSec,
      });
    }
  }

  /**
   * Start an attempt whose outcome is only known later (hashing a PIN takes a while). Throws
   * `RATE_LIMITED` while `key` is locked out, and also when the attempts already in progress could
   * use up what is left before the lockout: otherwise a burst of simultaneous guesses would all
   * pass {@link check} before the first failure is counted. Call the returned function once the
   * outcome was recorded with {@link fail} or {@link succeed}.
   */
  begin(key: string): () => void {
    this.check(key);
    const pending = this.#pending.get(key) ?? 0;
    const failures = this.#live(key)?.failures ?? 0;
    // After a lockout has passed, one attempt at a time.
    if (pending >= Math.max(1, this.#options.threshold - failures)) {
      throw BeaconError.rateLimited('Too many sign-in attempts at once. Try again in a moment.', {
        retryAfterSec: 1,
      });
    }
    this.#pending.set(key, pending + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (this.#pending.get(key) ?? 1) - 1;
      if (left > 0) this.#pending.set(key, left);
      else this.#pending.delete(key);
    };
  }

  fail(key: string): void {
    const now = this.#options.now();
    const entry = this.#live(key) ?? { failures: 0, lockedUntil: 0, lastFailure: now };
    entry.failures++;
    entry.lastFailure = now;
    if (entry.failures >= this.#options.threshold) {
      const exponent = entry.failures - this.#options.threshold;
      const delay = Math.min(this.#options.baseDelayMs * 2 ** exponent, this.#options.maxDelayMs);
      entry.lockedUntil = now + delay;
    }
    this.#entries.set(key, entry);
    if (this.#entries.size > 10_000) this.#prune();
  }

  succeed(key: string): void {
    this.#entries.delete(key);
  }

  #live(key: string): Entry | undefined {
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    if (this.#options.now() - entry.lastFailure > this.#options.forgetAfterMs) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry;
  }

  #prune(): void {
    const now = this.#options.now();
    for (const [key, entry] of this.#entries) {
      if (now - entry.lastFailure > this.#options.forgetAfterMs) this.#entries.delete(key);
    }
  }
}
