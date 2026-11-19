import type { ShowChangeEvent } from '@beacon/core';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';
import { statePreviewWithEffectsSchema } from './effects-contract.js';
import type { StatePreviewWithEffects } from './effects-contract.js';
import { retry } from './rig-queries.js';
import { useClient, useTopic } from './session.js';

/**
 * What the 2D plan previews: a cue of a cuelist (SPEC §5.4, `GET /cuelists/{id}/cues/{cueId}/state`)
 * or the caller's blind programmer (`GET /preview/programmer`). Both are plain reads: a preview
 * never sends a command, so it cannot change the output.
 */
export type PreviewSource =
  { kind: 'cue'; cuelistId: string; cueId: string } | { kind: 'programmer' };

/** Query-key prefix of every plan preview; invalidating it refetches the one on screen. */
export const PREVIEW_KEY = ['plan-preview'] as const;

export function previewKey(source: PreviewSource, mergeLive: boolean): readonly unknown[] {
  const merged = mergeLive ? 'live' : 'none';
  return source.kind === 'cue'
    ? [...PREVIEW_KEY, 'cue', source.cuelistId, source.cueId, merged]
    : [...PREVIEW_KEY, 'programmer', merged];
}

/** Does a committed change alter what a preview of `source` would show? */
export function changeAffectsPreview(event: ShowChangeEvent, source: PreviewSource): boolean {
  switch (event.entity) {
    case 'cue':
      // A cue of another cuelist cannot change this look (tracking never crosses cuelists).
      return source.kind === 'programmer' || !event.parentId || event.parentId === source.cuelistId;
    case 'cuelist':
      return source.kind === 'programmer' || event.ids.includes(source.cuelistId);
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
  /** Lay the look over what is live now (`merged=live`). */
  mergeLive: boolean;
}

/**
 * The resolved state the plan shows in Preview. It refetches when the source changes (a new
 * cue focused), when a `show.changes` event touches it, when the programmer topic reports a
 * change (blind edits) and, while merged with live, when playback moves. The previous result
 * stays on screen while the next one loads, so focusing cues does not flash.
 */
export function usePlanPreview(options: PlanPreviewOptions) {
  const { enabled, source, mergeLive } = options;
  const client = useClient();
  const refetchSoon = useCoalescedRefetch(120);
  const active = enabled && source !== null;

  const query = useQuery({
    queryKey: source ? previewKey(source, mergeLive) : [...PREVIEW_KEY, 'none'],
    queryFn: async (): Promise<StatePreviewWithEffects> => {
      if (!source) throw new Error('nothing to preview');
      const merged = mergeLive ? 'live' : 'none';
      const path =
        source.kind === 'cue'
          ? `/cuelists/${encodeURIComponent(source.cuelistId)}/cues/${encodeURIComponent(source.cueId)}/state`
          : '/preview/programmer';
      return client.request('GET', path, {
        query: { merged },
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
  useTopic(active && source?.kind === 'programmer' ? 'programmer' : null, refetchSoon);
  useTopic(active && mergeLive ? 'playback' : null, refetchSoon);

  return query;
}
