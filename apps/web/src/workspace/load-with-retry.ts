import { isNetworkError } from '@beacon/client';
import { BeaconError } from '@beacon/core';

/** Waits before asking again; the last one repeats while the server cannot be reached. */
export const LOAD_RETRY_DELAYS_MS = [300, 1000, 2000] as const;

export interface LoadRetryOptions {
  signal: AbortSignal;
  /** Called when the server has not been reached a few times in a row. */
  onWaiting?: () => void;
  delaysMs?: readonly number[];
}

/**
 * Load something the screen cannot be right without. While the server cannot be reached it keeps
 * asking until `signal` aborts (then it returns `undefined`). When the server answers with an
 * error of its own it asks as often as there are delays, and then throws. A refusal (signed out,
 * not allowed) is thrown at once.
 */
export async function loadWithRetry<T>(
  load: () => Promise<T>,
  { signal, onWaiting, delaysMs = LOAD_RETRY_DELAYS_MS }: LoadRetryOptions,
): Promise<T | undefined> {
  for (let attempt = 0; !signal.aborted; attempt++) {
    try {
      const result = await load();
      return signal.aborted ? undefined : result;
    } catch (error) {
      if (signal.aborted) return undefined;
      const offline = isNetworkError(error);
      const passing = BeaconError.is(error) && ['INTERNAL', 'RATE_LIMITED'].includes(error.code);
      const enough = attempt >= delaysMs.length;
      if (!offline && (!passing || enough)) throw error;
      if (attempt === delaysMs.length - 1) onWaiting?.();
    }
    await pause(delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 0, signal);
  }
  return undefined;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}
