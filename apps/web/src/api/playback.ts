import type { CuelistPlaybackState, PlaybackState } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { playbackWithTempoSchema } from './effects-contract.js';
import type { TempoState } from './effects-contract.js';
import { liveKeys, useLiveFeeds } from './live-feed.js';
import type { PlaybackEvents, TimedMastersEvent } from './live-feed.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';
import type { TempoSample } from './tempo.js';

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
  /** The global tempo with the time it was read, `null` until the server has reported one. */
  tempo: TempoSample | null;
  /** True once the first snapshot has arrived. */
  ready: boolean;
}

/** `GET /playback` as the web reads it: core's state plus the tempo. */
type PlaybackSnapshot = PlaybackState & { tempo?: TempoState | undefined };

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
  snapshot: PlaybackSnapshot | undefined,
  snapshotAt: number,
  events: PlaybackEvents | undefined,
  masters?: TimedMastersEvent | null,
  pushedTempo?: TempoSample | null,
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
  // A `masters` event newer than the snapshot wins over the snapshot's values.
  const pushed = masters && (!snapshot || masters.at > snapshotAt) ? masters.event : null;
  // The newer of the snapshot's tempo and the last one pushed on the `playback` topic.
  const fromSnapshot: TempoSample | null = snapshot?.tempo
    ? { bpm: snapshot.tempo.bpm, beatPhase: snapshot.tempo.beatPhase, at: snapshotAt }
    : null;
  const tempo =
    pushedTempo && (!fromSnapshot || pushedTempo.at > fromSnapshot.at) ? pushedTempo : fromSnapshot;
  return {
    grandMaster: pushed?.grandMaster ?? snapshot?.grandMaster ?? null,
    blackout: pushed?.blackout ?? snapshot?.blackout ?? null,
    cuelists,
    tempo,
    ready: snapshot !== undefined || Object.keys(events ?? {}).length > 0 || pushed !== null,
  };
}

/** Live playback state: every cuelist, the Grand Master and blackout. */
export function usePlaybackLive(): PlaybackLive {
  const client = useClient();
  useLiveFeeds('playback');
  const masters = useQuery<TimedMastersEvent | null>({
    queryKey: liveKeys.masters,
    // Filled by the WebSocket feed; null until the server has pushed a `masters` event.
    queryFn: ({ client: queryClient }) =>
      queryClient.getQueryData<TimedMastersEvent>(liveKeys.masters) ?? null,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const snapshot = useQuery({
    queryKey: liveKeys.playbackSnapshot,
    queryFn: () => client.request('GET', '/playback', { schema: playbackWithTempoSchema }),
    retry,
    // Kept current by the `masters` and cuelist events; a reconnect refetches it once
    // (LiveSync invalidates everything when the socket reopens).
  });
  const events = useQuery<PlaybackEvents>({
    queryKey: liveKeys.playbackEvents,
    // Filled by the WebSocket feed; a refetch just keeps what is there.
    queryFn: ({ client: queryClient }) => queryClient.getQueryData(liveKeys.playbackEvents) ?? {},
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const pushedTempo = useQuery<TempoSample | null>({
    queryKey: liveKeys.tempo,
    // Filled by the WebSocket feed when playback events carry the tempo.
    queryFn: ({ client: queryClient }) =>
      queryClient.getQueryData<TempoSample>(liveKeys.tempo) ?? null,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const { data, dataUpdatedAt } = snapshot;
  const mastersData = masters.data ?? null;
  const tempoData = pushedTempo.data ?? null;
  return useMemo(
    () => mergePlayback(data, dataUpdatedAt, events.data, mastersData, tempoData),
    [data, dataUpdatedAt, events.data, mastersData, tempoData],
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

/** The cue a cuelist is releasing and how far the release fade has got. */
export interface ReleasingCue {
  cueId: string | null;
  cueNumber: string;
  /** Progress of the release fade, 0..1 (1 = the cuelist is off). */
  progress: number;
}

/**
 * The cue that is fading out because its cuelist is being released, or `null`. The server reports
 * no active cue while a release runs (only `releasing` and the fade's `progress`), so this
 * remembers the cue the cuelist was last running.
 */
export function useReleasingCue(cuelistId: string | null): ReleasingCue | null {
  const live = useCuelistLive(cuelistId);
  const [last, setLast] = useState<{
    cuelistId: string;
    cueId: string | null;
    cueNumber: string;
  } | null>(null);
  if (live && cuelistId !== null && live.activeCueNumber !== null) {
    if (
      last?.cuelistId !== cuelistId ||
      last.cueId !== live.activeCueId ||
      last.cueNumber !== live.activeCueNumber
    ) {
      setLast({ cuelistId, cueId: live.activeCueId, cueNumber: live.activeCueNumber });
    }
  }
  if (!live || !live.releasing || live.activeCueNumber !== null) return null;
  if (!last || last.cuelistId !== cuelistId) return null;
  return { cueId: last.cueId, cueNumber: last.cueNumber, progress: live.progress };
}

/**
 * The blackout state as the cache knows it right now (a pushed `masters` event newer than the
 * `GET /playback` snapshot wins), or `null` before anything has arrived. For key handlers that
 * must not subscribe to live updates.
 */
export function readBlackout(queryClient: QueryClient): boolean | null {
  const snapshotState = queryClient.getQueryState(liveKeys.playbackSnapshot);
  const snapshot = queryClient.getQueryData<PlaybackSnapshot>(liveKeys.playbackSnapshot);
  const masters = queryClient.getQueryData<TimedMastersEvent>(liveKeys.masters);
  if (masters && (!snapshot || masters.at > (snapshotState?.dataUpdatedAt ?? 0))) {
    return masters.event.blackout;
  }
  return snapshot?.blackout ?? null;
}
