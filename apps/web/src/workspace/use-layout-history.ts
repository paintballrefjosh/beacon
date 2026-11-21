import type { DockviewApi } from 'dockview-react';
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { LayoutHistory } from './layout-history.js';
import { captureSnapshot, restoreSnapshot } from './layout-manager.js';
import type { LayoutSnapshot } from './layout-store.js';

/**
 * How long the layout must be still before a step is recorded. A resize drag fires an event per
 * pixel; waiting for it to settle makes the whole drag one step.
 */
export const HISTORY_DEBOUNCE_MS = 400;
/** Layout events a restore causes arrive a moment later; they are not new steps. */
const SETTLE_MS = 100;

export interface LayoutHistoryControls {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
}

interface Live {
  flush: () => Promise<void>;
  apply: (snapshot: LayoutSnapshot) => Promise<void>;
}

/**
 * Undo/redo for the dockview layout: every settled change (panel added, closed, moved, resized,
 * maximized, floated, popped out) becomes a step, up to 50 of them. `enabled`
 * is false while the layout is loading or locked by an administrator: nothing is recorded and
 * there is nothing to undo.
 */
export function useLayoutHistory(
  api: DockviewApi | null,
  enabled: boolean,
  options: { debounceMs?: number; onError?: (error: unknown) => void } = {},
): LayoutHistoryControls {
  const history = useMemo(() => new LayoutHistory(), []);
  const state = useSyncExternalStore(history.subscribe, history.getState, history.getState);
  const live = useRef<Live | null>(null);
  const busy = useRef(false);
  const debounceMs = options.debounceMs ?? HISTORY_DEBOUNCE_MS;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;

  useEffect(() => {
    if (!api || !enabled) {
      history.reset(null);
      live.current = null;
      return;
    }
    let cancelled = false;
    // No recording until the starting layout is captured, and while a restore settles.
    let suppressed = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;

    const capture = async () => {
      const mine = ++generation;
      const snapshot = await captureSnapshot(api);
      if (cancelled || suppressed || mine !== generation) return;
      history.record(snapshot);
    };
    const schedule = () => {
      if (suppressed) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void capture();
      }, debounceMs);
    };

    live.current = {
      // A change still waiting for its debounce becomes a step now (undo right after a change).
      flush: async () => {
        if (timer === undefined) return;
        clearTimeout(timer);
        timer = undefined;
        await capture();
      },
      apply: async (snapshot) => {
        suppressed = true;
        clearTimeout(timer);
        timer = undefined;
        clearTimeout(settleTimer);
        try {
          await restoreSnapshot(api, snapshot);
        } finally {
          // Resume recording once the events of this restore are over; the next undo need not wait.
          settleTimer = setTimeout(() => {
            if (!cancelled) suppressed = false;
          }, SETTLE_MS);
        }
      },
    };

    void captureSnapshot(api).then((snapshot) => {
      if (cancelled) return;
      history.reset(snapshot);
      suppressed = false;
    });

    const subscriptions = [
      api.onDidLayoutChange(schedule),
      api.onDidMaximizedGroupChange(schedule),
      api.onDidAddPopoutGroup(schedule),
      api.onDidRemovePopoutGroup(schedule),
      api.onDidPopoutGroupPositionChange(schedule),
      api.onDidPopoutGroupSizeChange(schedule),
    ];
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      live.current = null;
      for (const subscription of subscriptions) subscription.dispose();
    };
  }, [api, enabled, history, debounceMs]);

  const step = async (direction: 'undo' | 'redo') => {
    const current = live.current;
    if (!current || busy.current) return;
    busy.current = true;
    try {
      await current.flush();
      const snapshot = direction === 'undo' ? history.undo() : history.redo();
      if (snapshot) await current.apply(snapshot);
    } catch (error) {
      onErrorRef.current?.(error);
    } finally {
      busy.current = false;
    }
  };

  return {
    canUndo: enabled && state.canUndo,
    canRedo: enabled && state.canRedo,
    undo: () => step('undo'),
    redo: () => step('redo'),
  };
}
