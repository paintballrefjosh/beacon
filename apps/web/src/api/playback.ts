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
  /** Fades and follow/wait timers are frozen (Pause). */
  paused: boolean;
  /**
   * The cue whose fill recedes: the cue a Back just left, or (while `releasing`) the cue being
   * released. `null` when there is none.
   */
  leavingCueId: string | null;
  /** How full (0..1) the leaving cue's fill was when it started to leave. */
  leavingFrom: number;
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
    paused: state.paused,
    leavingCueId: state.leavingCueId,
    leavingFrom: state.leavingFrom,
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
      paused: event.paused ?? false,
      leavingCueId: event.leavingCueId ?? null,
      leavingFrom: event.leavingFrom ?? 1,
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
  paused: boolean;
  /** The running transition is a Back: this cue was reached, the cue it left recedes. */
  backing: boolean;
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
      paused: live.paused,
      backing: live.leavingCueId !== null && !live.releasing,
    };
  }, [live]);
}

/**
 * A cue whose fill is receding: the cue being released (`release`) or the cue a Back just left
 * (`back`).
 */
export interface LeavingCue {
  cueId: string | null;
  cueNumber: string | null;
  kind: 'release' | 'back';
  /** Progress of the fade it recedes over, 0..1 (1 = done). */
  progress: number;
  /** How full (0..1) its fill was when it started to leave, so the recede never jumps. */
  from: number;
  paused: boolean;
}

/**
 * The cue that is fading out, or `null`: the released cue while a release runs, or the cue a Back
 * left while the Back fades. The server names it (`leavingCueId`) and says how full its fill was.
 * A server that does not (an older one) reports no active cue during a release, so the cue the
 * cuelist was last running is remembered and its fill is taken as full.
 */
export function useLeavingCue(cuelistId: string | null): LeavingCue | null {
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
  if (!live) return null;
  if (live.releasing && live.activeCueNumber === null) {
    if (live.leavingCueId !== null) {
      return {
        cueId: live.leavingCueId,
        cueNumber: null,
        kind: 'release',
        progress: live.progress,
        from: live.leavingFrom,
        paused: live.paused,
      };
    }
    if (!last || last.cuelistId !== cuelistId) return null;
    return {
      cueId: last.cueId,
      cueNumber: last.cueNumber,
      kind: 'release',
      progress: live.progress,
      from: 1,
      paused: live.paused,
    };
  }
  if (!live.releasing && live.leavingCueId !== null && live.progress < 1) {
    return {
      cueId: live.leavingCueId,
      cueNumber: null,
      kind: 'back',
      progress: live.progress,
      from: live.leavingFrom,
      paused: live.paused,
    };
  }
  return null;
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
