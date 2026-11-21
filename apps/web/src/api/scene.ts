import type { SceneChanges, VenueScene } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { queryKeys } from '../lib/changes.js';
import { errorMessage } from '../lib/errors.js';
import { rigKeys } from '../lib/rig-cache.js';
import { applySceneChanges, mergeSceneChanges } from '../lib/scene.js';
import { useVenueScene } from './rig-queries.js';
import { useClient } from './session.js';

/** How often edits are sent while they keep coming (a slider drag). */
export const SCENE_SEND_INTERVAL_MS = 250;

export interface SceneUpdates {
  /** Show `changes` at once and send them (merged with other recent edits) shortly. */
  update: (changes: SceneChanges) => void;
  /** Send what is waiting now and wait for the answer. */
  flush: () => Promise<void>;
  /**
   * The scene as the controls should show it: the cached scene with the edits that have not been
   * answered laid over it, updated in the same render as the edit (a controlled input must not
   * snap back for a moment).
   */
  scene: VenueScene | undefined;
  /** The last send failed (the view went back to what the server has). */
  error: string | null;
  clearError: () => void;
}

/**
 * Live edits of the 3D scene (`venue.scene.update`): each edit updates the cached scene
 * immediately, so the 3D view follows the controls, and the edits are sent together every
 * 250 ms (the server then merges them into one undo step). A refused edit puts the view back
 * to what the server has and reports why.
 */
export function useSceneUpdates(): SceneUpdates {
  const client = useClient();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [overlay, setOverlay] = useState<SceneChanges | null>(null);
  const cached = useVenueScene().data;
  const pending = useRef<SceneChanges | null>(null);
  /** Edits sent and not answered yet. */
  const sending = useRef<SceneChanges | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflight = useRef<Promise<void>>(Promise.resolve());
  const mounted = useRef(true);

  const send = useCallback((): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    // Sends never overlap: the second waits for the first so the server sees them in order.
    inflight.current = inflight.current.then(async () => {
      const changes = pending.current;
      if (!changes) return;
      pending.current = null;
      sending.current = changes;
      try {
        const scene = await client.updateScene(changes);
        sending.current = null;
        // A newer edit is already on screen; its own send will bring the final state.
        if (pending.current === null) queryClient.setQueryData(rigKeys.scene, scene);
        void queryClient.invalidateQueries({ queryKey: queryKeys.history });
        // After the cache listeners have run, so the controls never show the old scene.
        setTimeout(() => {
          if (!pending.current && !sending.current) setOverlay(null);
        }, 0);
      } catch (caught) {
        sending.current = null;
        pending.current = null;
        if (mounted.current) {
          setOverlay(null);
          setError(errorMessage(t, caught));
        }
        await queryClient.invalidateQueries({ queryKey: rigKeys.scene });
      }
    });
    return inflight.current;
  }, [client, queryClient, t]);

  const update = useCallback(
    (changes: SceneChanges) => {
      setError(null);
      pending.current = mergeSceneChanges(pending.current, changes);
      setOverlay((current) => mergeSceneChanges(current, changes));
      queryClient.setQueryData<VenueScene>(rigKeys.scene, (current) =>
        current ? applySceneChanges(current, changes) : current,
      );
      timer.current ??= setTimeout(() => void send(), SCENE_SEND_INTERVAL_MS);
    },
    [queryClient, send],
  );

  const clearError = useCallback(() => setError(null), []);

  // A scene fetched while edits are still on their way (the echo of an earlier change, say) must
  // not undo them on screen: lay the unanswered edits over it.
  useEffect(
    () =>
      queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        if (event.action.manual) return;
        if (JSON.stringify(event.query.queryKey) !== JSON.stringify(rigKeys.scene)) return;
        const unanswered =
          sending.current && pending.current
            ? mergeSceneChanges(sending.current, pending.current)
            : (sending.current ?? pending.current);
        const fetched = event.query.state.data as VenueScene | undefined;
        if (unanswered && fetched) {
          queryClient.setQueryData(rigKeys.scene, applySceneChanges(fetched, unanswered));
        }
      }),
    [queryClient],
  );

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pending.current) void send();
    };
  }, [send]);

  const scene = cached && overlay ? applySceneChanges(cached, overlay) : cached;
  return { scene, update, flush: send, error, clearError };
}
