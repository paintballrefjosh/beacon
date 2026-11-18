import type { BeaconSocket } from '@beacon/client';
import type { PlaybackEvent, ProgrammerBuffer } from '@beacon/core';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useAuth } from './session.js';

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
};

/** Grand Master and blackout as pushed by the server. */
export interface MastersEvent {
  grandMaster: number;
  blackout: boolean;
}

export interface TimedMastersEvent {
  event: MastersEvent;
  at: number;
}

/**
 * Recognise a `masters` event among the `playback` topic's payloads: `{ grandMaster, blackout }`
 * (optionally tagged or nested under `masters`), with no `cuelistId`. Tolerant on purpose, so a
 * server that adds fields does not break it.
 */
export function parseMastersEvent(data: unknown): MastersEvent | null {
  if (typeof data !== 'object' || data === null) return null;
  const record = data as Record<string, unknown>;
  const body =
    typeof record['masters'] === 'object' && record['masters'] !== null
      ? (record['masters'] as Record<string, unknown>)
      : record;
  if ('cuelistId' in body) return null;
  const { grandMaster, blackout } = body;
  if (typeof grandMaster !== 'number' || typeof blackout !== 'boolean') return null;
  return { grandMaster: Math.min(1, Math.max(0, grandMaster)), blackout };
}

export interface TimedPlaybackEvent {
  event: PlaybackEvent;
  /** When it arrived (ms since the epoch), to tell it from an older `GET /playback`. */
  at: number;
}

export type PlaybackEvents = Readonly<Record<string, TimedPlaybackEvent>>;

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
        ? socket.subscribe('playback', (event: unknown) => {
            const masters = parseMastersEvent(event);
            if (masters) {
              queryClient.setQueryData<TimedMastersEvent>(liveKeys.masters, {
                event: masters,
                at: Date.now(),
              });
              return;
            }
            const cuelist = event as PlaybackEvent;
            if (typeof cuelist.cuelistId !== 'string') return;
            queryClient.setQueryData<PlaybackEvents>(liveKeys.playbackEvents, (current) => ({
              ...current,
              [cuelist.cuelistId]: { event: cuelist, at: Date.now() },
            }));
          })
        : socket.subscribe('programmer', (buffer) => {
            queryClient.setQueryData<ProgrammerBuffer>(liveKeys.programmer, buffer);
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
