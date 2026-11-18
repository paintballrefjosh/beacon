import { playbackStateSchema } from '@beacon/core';
import type { CuelistPlaybackState, PlaybackState } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { liveKeys, useLiveFeeds } from './live-feed.js';
import type { PlaybackEvents } from './live-feed.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';

/** What one cuelist is doing, from `GET /playback` overlaid with `playback` WS events. */
export interface CuelistLive {
  cuelistId: string;
  activeCueId: string | null;
  activeCueNumber: string | null;
  activeCueName: string | null;
  nextCueId: string | null;
  nextCueNumber: string | null;
  /** Progress of the running transition, 0..1 (1 = complete). */
  progress: number;
  /** Seconds until a follow/wait trigger fires, or null. */
  pendingTriggerSec: number | null;
  master: number;
  releasing: boolean;
}

export interface PlaybackLive {
  /** `null` until `GET /playback` has answered. */
  grandMaster: number | null;
  blackout: boolean | null;
  cuelists: ReadonlyMap<string, CuelistLive>;
  /** True once the first snapshot has arrived. */
  ready: boolean;
}

export interface PlaybackOptions {
  /**
   * Re-read `GET /playback` this often. The `playback` topic carries cuelists only, so the
   * Grand Master and blackout (which another window may change) need a slow poll.
   */
  pollMs?: number;
}

function fromState(state: CuelistPlaybackState): CuelistLive {
  return {
    cuelistId: state.cuelistId,
    activeCueId: state.activeCueId,
    activeCueNumber: state.activeCueNumber,
    activeCueName: state.activeCueName,
    nextCueId: state.nextCueId,
    nextCueNumber: state.nextCueNumber,
    progress: state.progress,
    pendingTriggerSec: state.pendingTriggerSec,
    master: state.master,
    releasing: state.releasing,
  };
}

/** Merge the snapshot with the WS events that arrived after it. Exported for tests. */
export function mergePlayback(
  snapshot: PlaybackState | undefined,
  snapshotAt: number,
  events: PlaybackEvents | undefined,
): PlaybackLive {
  const cuelists = new Map<string, CuelistLive>();
  for (const state of snapshot?.cuelists ?? []) cuelists.set(state.cuelistId, fromState(state));
  for (const { event, at } of Object.values(events ?? {})) {
    if (snapshot && at <= snapshotAt) continue; // the snapshot is newer
    const before = cuelists.get(event.cuelistId);
    const nextCueNumber = event.nextCue ?? null;
    cuelists.set(event.cuelistId, {
      cuelistId: event.cuelistId,
      activeCueId: event.activeCueId ?? null,
      activeCueNumber: event.activeCue,
      activeCueName: event.activeCueName ?? null,
      // Events carry the next cue's number only; keep the id when it is still the same cue.
      nextCueId: before?.nextCueNumber === nextCueNumber ? (before?.nextCueId ?? null) : null,
      nextCueNumber,
      progress: event.progress,
      pendingTriggerSec: event.pendingTriggerSec ?? null,
      master: event.master ?? before?.master ?? 1,
      releasing: event.releasing ?? false,
    });
  }
  return {
    grandMaster: snapshot?.grandMaster ?? null,
    blackout: snapshot?.blackout ?? null,
    cuelists,
    ready: snapshot !== undefined || Object.keys(events ?? {}).length > 0,
  };
}

/** Live playback state: every cuelist, the Grand Master and blackout. */
export function usePlaybackLive(options: PlaybackOptions = {}): PlaybackLive {
  const client = useClient();
  useLiveFeeds('playback');
  const snapshot = useQuery({
    queryKey: liveKeys.playbackSnapshot,
    queryFn: () => client.request('GET', '/playback', { schema: playbackStateSchema }),
    retry,
    refetchInterval: options.pollMs ?? false,
  });
  const events = useQuery<PlaybackEvents>({
    queryKey: liveKeys.playbackEvents,
    // Filled by the WebSocket feed; a refetch just keeps what is there.
    queryFn: ({ client: queryClient }) => queryClient.getQueryData(liveKeys.playbackEvents) ?? {},
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const { data, dataUpdatedAt } = snapshot;
  return useMemo(
    () => mergePlayback(data, dataUpdatedAt, events.data),
    [data, dataUpdatedAt, events.data],
  );
}

/** The live state of one cuelist (also while it is not running), or `null` when unknown. */
export function useCuelistLive(cuelistId: string | null): CuelistLive | null {
  const live = usePlaybackLive();
  return cuelistId === null ? null : (live.cuelists.get(cuelistId) ?? null);
}

/** The cue a cuelist is currently running. */
export interface ActiveCue {
  cueId: string | null;
  cueNumber: string;
  cueName: string | null;
  /** Progress of the running transition, 0..1. */
  progress: number;
  nextCueId: string | null;
  nextCueNumber: string | null;
  pendingTriggerSec: number | null;
  releasing: boolean;
}

/**
 * The live (running) cue of a cuelist, for the "active" marker in the Cuelists pool, the Cue
 * Sheet and the Playback panel. `null` while the cuelist is not running.
 */
export function useActiveCue(cuelistId: string | null): ActiveCue | null {
  const live = useCuelistLive(cuelistId);
  return useMemo(() => {
    if (!live || live.activeCueNumber === null) return null;
    return {
      cueId: live.activeCueId,
      cueNumber: live.activeCueNumber,
      cueName: live.activeCueName,
      progress: live.progress,
      nextCueId: live.nextCueId,
      nextCueNumber: live.nextCueNumber,
      pendingTriggerSec: live.pendingTriggerSec,
      releasing: live.releasing,
    };
  }, [live]);
}
