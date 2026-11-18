import { useEffect } from 'react';

/**
 * "Show this in the 2D plan's Preview mode." The plan keeps its Live/Preview mode in its own
 * state, so other parts of the app (the AI Review panel, a cue row, a toast) ask for Preview
 * through this tiny module-level store instead of reaching into the plan. The request waits for
 * the plan to mount (it may be a closed panel that is being opened), and expires after a few
 * seconds so a plan opened much later does not flip to Preview unprompted.
 */
const EXPIRES_MS = 10_000;

let requestedAt: number | null = null;
const listeners = new Set<() => void>();

export const planPreviewRequest = {
  /** Ask the plan to switch to Preview. */
  request(): void {
    requestedAt = Date.now();
    for (const listener of [...listeners]) listener();
  },
  /** Take the pending request (true once), clearing it. */
  take(): boolean {
    const pending = requestedAt !== null && Date.now() - requestedAt < EXPIRES_MS;
    requestedAt = null;
    return pending;
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

/** Called by the plan: run `onRequest` for a request made before or after it mounted. */
export function usePlanPreviewRequest(onRequest: () => void): void {
  useEffect(() => {
    if (planPreviewRequest.take()) onRequest();
    return planPreviewRequest.subscribe(() => {
      if (planPreviewRequest.take()) onRequest();
    });
  }, [onRequest]);
}
