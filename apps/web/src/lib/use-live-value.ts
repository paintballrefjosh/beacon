import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createThrottle, FADER_INTERVAL_MS } from './throttle.js';
import type { Throttled } from './throttle.js';

/** How long an optimistic value is shown before the server's value takes over again. */
export const OPTIMISTIC_SETTLE_MS = 900;

/**
 * A control's value with optimism: `set` shows a value at once (before the server confirms it),
 * and after it settles the server's value is shown again, so a rejected edit snaps back.
 */
export function useOptimisticValue<T>(
  server: T,
  settleMs: number = OPTIMISTIC_SETTLE_MS,
): [value: T, set: (value: T) => void, optimistic: boolean, drop: () => void] {
  const [local, setLocal] = useState<{ value: T } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Forget the optimistic value now (the server has spoken, e.g. the programmer was cleared). */
  const drop = useCallback(() => {
    clearTimeout(timer.current);
    setLocal(null);
  }, []);
  const set = useCallback(
    (value: T) => {
      setLocal({ value });
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setLocal(null), settleMs);
    },
    [settleMs],
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  return [local ? local.value : server, set, local !== null, drop];
}

/**
 * A throttled sender for dragged controls (about 30 sends a second, the last value always
 * arrives). The pending value is flushed when the component unmounts.
 */
export function useThrottledSender<T>(
  send: (value: T) => void,
  intervalMs: number = FADER_INTERVAL_MS,
): Throttled<T> {
  const sendRef = useRef(send);
  sendRef.current = send;
  const throttle = useMemo(
    () => createThrottle<T>((value) => sendRef.current(value), intervalMs),
    [intervalMs],
  );
  useEffect(() => () => throttle.flush(), [throttle]);
  return throttle;
}
