/** How often a dragged fader or pad sends a command (about 30 per second). */
export const FADER_INTERVAL_MS = 33;

export interface Throttled<T> {
  /** Send now when the interval has passed, else remember the value and send it later. */
  push(value: T): void;
  /** Send the remembered value (if any) right away, e.g. when a drag ends. */
  flush(): void;
  /** Forget the remembered value. */
  cancel(): void;
}

/**
 * Rate-limits a stream of values to one `send` per `intervalMs`. The first value goes out at
 * once (leading edge); values arriving faster are coalesced and the LAST one is always sent
 * (trailing edge), so the output ends exactly where the fader stopped.
 */
export function createThrottle<T>(
  send: (value: T) => void,
  intervalMs: number = FADER_INTERVAL_MS,
  now: () => number = () => Date.now(),
): Throttled<T> {
  let lastSent = Number.NEGATIVE_INFINITY;
  let pending: { value: T } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const fire = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!pending) return;
    const { value } = pending;
    pending = null;
    lastSent = now();
    send(value);
  };

  return {
    push(value) {
      pending = { value };
      const wait = lastSent + intervalMs - now();
      if (wait <= 0) fire();
      else timer ??= setTimeout(fire, wait);
    },
    flush: fire,
    cancel() {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pending = null;
    },
  };
}
