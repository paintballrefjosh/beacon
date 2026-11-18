import { useEffect } from 'react';
import type { FixtureLookStore } from '../lib/plan/look-store.js';
import { useTopic } from './session.js';

/**
 * Feed `store` from the `state:fixtures` WebSocket topic while `enabled` (the 2D plan in Live
 * mode). The server sends a full state right after subscribing and after a reconnect, then
 * only the fixtures that changed (at most ~30 Hz); the store merges them. Handlers write to
 * the store, never to React state, so a busy stream does not re-render anything.
 *
 * Switching off clears the store, so a later Live starts from the next full event instead of
 * showing a stale look.
 */
export function useFixtureStateStream(store: FixtureLookStore, enabled: boolean): void {
  useTopic(enabled ? 'state:fixtures' : null, (event) => {
    store.applyEvent(event);
  });
  useEffect(() => {
    if (!enabled) return;
    return () => store.clear();
  }, [store, enabled]);
}
