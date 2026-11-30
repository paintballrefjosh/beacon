import type { BeaconSocket } from '@beacon/client';
import type { PlaybackEvent, ProgrammerBuffer } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { tempoStateSchema, programmerWithEffectsSchema } from './effects-contract.js';
import type { ProgrammerWithEffects } from './effects-contract.js';
import { setPushedData } from './query-client.js';
import { useAuth } from './session.js';
import type { TempoSample } from './tempo.js';

/**
 * Live state pushed over the WebSocket (`playback`, `programmer`), kept in the query cache so
 * every panel reads the same data. The panels call {@link useLiveFeeds}; the socket is
 * subscribed once per topic however many panels are mounted, and unsubscribed when the last
 * one unmounts.
 */
export const liveKeys = {
  /** Latest `playback` event per cuelist: `Record<cuelistId, TimedPlaybackEvent>`. */
  playbackEvents: ['live', 'playback-events'] as const,
  /** The caller's own programmer buffer. */
  programmer: ['live', 'programmer'] as const,
  /** `GET /playback` (Grand Master, blackout and the first cuelist snapshot). */
  playbackSnapshot: ['live', 'playback'] as const,
  /** Latest `masters` event (Grand Master and blackout pushed on the `playback` topic). */
  masters: ['live', 'masters'] as const,
  /** Latest tempo reading pushed with a `playback` event (`TempoSample`). */
  tempo: ['live', 'tempo'] as const,
};

/** The tempo a playback or masters event carries, when it carries one. */
function tempoOf(event: object): TempoSample | null {
  const parsed = tempoStateSchema.safeParse((event as { tempo?: unknown }).tempo);
  return parsed.success ? { ...parsed.data, at: Date.now() } : null;
}

/**
 * A programmer event as the cache stores it. Events from a server older than the effects
 * contract (or parsed by a core that does not know the fields yet) carry no `effects`; the
 * ones we already know are kept rather than dropped.
 */
export function programmerFromEvent(
  event: ProgrammerBuffer,
  previous: ProgrammerWithEffects | undefined,
): ProgrammerWithEffects {
  const parsed = programmerWithEffectsSchema.safeParse(event);
  const hasEffects = typeof event === 'object' && 'effects' in event;
  if (parsed.success && hasEffects) return parsed.data;
  return {
    ...event,
    effects: previous?.effects ?? [],
    programEffects: previous?.programEffects ?? [],
  };
}

/** Grand Master and blackout as pushed by the server. */
export interface MastersEvent {
  grandMaster: number;
  blackout: boolean;
}

export interface TimedMastersEvent {
  event: MastersEvent;
  at: number;
}

export interface TimedPlaybackEvent {
  event: PlaybackEvent;
  /** When it arrived (ms since the epoch), to tell it from an older `GET /playback`. */
  at: number;
}

export type PlaybackEvents = Readonly<Record<string, TimedPlaybackEvent>>;

function joinOffs(...offs: (() => void)[]): () => void {
  return () => {
    for (const off of offs) off();
  };
}

interface Feed {
  refs: number;
  off: () => void;
}

const feeds = new WeakMap<object, Map<string, Feed>>();

function acquire(
  socket: BeaconSocket,
  queryClient: QueryClient,
  topic: 'playback' | 'programmer',
): () => void {
  let byTopic = feeds.get(socket);
  if (!byTopic) {
    byTopic = new Map<string, Feed>();
    feeds.set(socket, byTopic);
  }
  let feed = byTopic.get(topic);
  if (!feed) {
    const off =
      topic === 'playback'
        ? joinOffs(
            // Cuelist events. The client delivers the Grand Master / blackout on the virtual
            // `masters` topic (the server sends both on `playback`), so none arrive here.
            socket.subscribe('playback', (cuelist: PlaybackEvent) => {
              const tempo = tempoOf(cuelist);
              if (tempo) queryClient.setQueryData<TempoSample>(liveKeys.tempo, tempo);
              queryClient.setQueryData<PlaybackEvents>(liveKeys.playbackEvents, (current) => ({
                ...current,
                [cuelist.cuelistId]: { event: cuelist, at: Date.now() },
              }));
            }),
            socket.subscribe('masters', (masters) => {
              const { grandMaster, blackout } = masters;
              const tempo = tempoOf(masters);
              if (tempo) queryClient.setQueryData<TempoSample>(liveKeys.tempo, tempo);
              queryClient.setQueryData<TimedMastersEvent>(liveKeys.masters, {
                event: { grandMaster, blackout },
                at: Date.now(),
              });
            }),
          )
        : socket.subscribe('programmer', (buffer) => {
            setPushedData<ProgrammerWithEffects>(queryClient, liveKeys.programmer, (previous) =>
              programmerFromEvent(buffer, previous),
            );
          });
    feed = { refs: 0, off };
    byTopic.set(topic, feed);
  }
  feed.refs++;
  const held = feed;
  return () => {
    held.refs--;
    if (held.refs <= 0) {
      held.off();
      byTopic.delete(topic);
    }
  };
}

/** Keep the named live topics flowing into the query cache while the caller is mounted. */
export function useLiveFeeds(...topics: readonly ('playback' | 'programmer')[]): void {
  const { socket } = useAuth();
  const queryClient = useQueryClient();
  const key = topics.join(',');
  useEffect(() => {
    if (!socket) return;
    const releases = key
      .split(',')
      .filter(Boolean)
      .map((topic) => acquire(socket, queryClient, topic as 'playback' | 'programmer'));
    return () => {
      for (const release of releases) release();
    };
  }, [socket, queryClient, key]);
}
