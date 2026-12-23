import type { ShowChangeEvent } from '@beacon/core';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { statePreviewWithEffectsSchema } from './effects-contract.js';
import type { StatePreviewWithEffects } from './effects-contract.js';
import { retry } from './rig-queries.js';
import { useClient, useTopic } from './session.js';

/**
 * What the 2D plan previews: a cue of a cuelist (SPEC §5.4, `GET /cuelists/{id}/cues/{cueId}/state`).
 * It is a plain read: a preview never sends a command, so it cannot change the output.
 */
export interface PreviewSource {
  cuelistId: string;
  cueId: string;
}

/** Query-key prefix of every plan preview; invalidating it refetches the one on screen. */
export const PREVIEW_KEY = ['plan-preview'] as const;

export function previewKey(source: PreviewSource): readonly unknown[] {
  return [...PREVIEW_KEY, 'cue', source.cuelistId, source.cueId];
}

/** Does a committed change alter what a preview of `source` would show? */
export function changeAffectsPreview(event: ShowChangeEvent, source: PreviewSource): boolean {
  switch (event.entity) {
    case 'cue':
      // A cue of another cuelist cannot change this look (tracking never crosses cuelists).
      return !event.parentId || event.parentId === source.cuelistId;
    case 'cuelist':
      return event.ids.includes(source.cuelistId);
    // Presets, patch and profiles resolve into every look.
    case 'preset':
    case 'fixture':
    case 'profile':
    case 'effect':
    case 'show':
    case 'venue':
      return true;
    default:
      return false;
  }
}

/** Refetches coalesced: a burst of events (a fader drag) causes one request per window. */
function useCoalescedRefetch(windowMs: number): () => void {
  const queryClient = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => {
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      void queryClient.invalidateQueries({ queryKey: PREVIEW_KEY });
    }, windowMs);
  }, [queryClient, windowMs]);
}

export interface PlanPreviewOptions {
  /** Preview mode is on; off disables the query and every subscription. */
  enabled: boolean;
  /** What to preview, or `null` for nothing (no cue focused). */
  source: PreviewSource | null;
}

/**
 * The resolved state the plan shows in Preview. It refetches when the source changes (a new
 * cue focused) and when a `show.changes` event touches it. The previous result
 * stays on screen while the next one loads, so focusing cues does not flash.
 */
export function usePlanPreview(options: PlanPreviewOptions) {
  const { enabled, source } = options;
  const client = useClient();
  const refetchSoon = useCoalescedRefetch(120);
  const active = enabled && source !== null;

  const query = useQuery({
    queryKey: source ? previewKey(source) : [...PREVIEW_KEY, 'none'],
    queryFn: async (): Promise<StatePreviewWithEffects> => {
      if (!source) throw new Error('nothing to preview');
      const path = `/cuelists/${encodeURIComponent(source.cuelistId)}/cues/${encodeURIComponent(source.cueId)}/state`;
      return client.request('GET', path, {
        query: { merged: 'none' },
        schema: statePreviewWithEffectsSchema,
      });
    },
    enabled: active,
    placeholderData: keepPreviousData,
    retry,
  });

  useTopic(active ? 'show.changes' : null, (event) => {
    if (source && changeAffectsPreview(event, source)) refetchSoon();
  });

  return query;
}
