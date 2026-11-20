import type { BeaconSocket } from '@beacon/client';
import { timecodeInternalLocate, timecodeInternalStart, timecodeInternalStop } from '@beacon/core';
import type { TimecodeRate, TimecodeSourceStatus } from '@beacon/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect } from 'react';
import { useLiveCommand } from './live-command.js';
import { useAuth, useClient } from './session.js';

/** `GET /timecode`, kept current by the `timecode` WebSocket topic. */
export const timecodeKeys = {
  sources: ['timecode', 'sources'] as const,
};

/** One status event replaces (or adds) its source in the cached list. */
export function upsertSource(
  current: readonly TimecodeSourceStatus[] | undefined,
  event: TimecodeSourceStatus,
): TimecodeSourceStatus[] {
  const list = current ?? [];
  return list.some((s) => s.id === event.id)
    ? list.map((s) => (s.id === event.id ? event : s))
    : [...list, event];
}

interface Feed {
  refs: number;
  off: () => void;
}
const feeds = new WeakMap<object, Feed>();

/**
 * One `timecode` subscription per socket, shared by every panel that shows a readout (events
 * come at up to 10 Hz per source: they are written to the query cache once, not once per panel).
 */
function acquire(socket: BeaconSocket, queryClient: QueryClient): () => void {
  let feed = feeds.get(socket);
  if (!feed) {
    const off = socket.subscribe('timecode', (event: TimecodeSourceStatus) => {
      queryClient.setQueryData<TimecodeSourceStatus[]>(timecodeKeys.sources, (current) =>
        upsertSource(current, event),
      );
    });
    feed = { refs: 0, off };
    feeds.set(socket, feed);
  }
  feed.refs++;
  const held = feed;
  return () => {
    held.refs--;
    if (held.refs <= 0) {
      held.off();
      feeds.delete(socket);
    }
  };
}

/**
 * The timecode sources (the internal generator and the MIDI surfaces with MTC input) with their
 * live position, while the caller is mounted. `enabled: false` skips the request and the feed.
 */
export function useTimecodeSources(enabled = true) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { socket } = useAuth();
  useEffect(() => {
    if (!enabled || !socket) return;
    return acquire(socket, queryClient);
  }, [enabled, socket, queryClient]);
  return useQuery({
    queryKey: timecodeKeys.sources,
    queryFn: () => client.timecodeSources(),
    enabled,
    staleTime: Infinity,
  });
}

/** One source's status (`undefined` until known), re-rendering only when that source changes. */
export function useTimecodeSource(sourceId: string | null, enabled = true) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { socket } = useAuth();
  const active = enabled && sourceId !== null;
  useEffect(() => {
    if (!active || !socket) return;
    return acquire(socket, queryClient);
  }, [active, socket, queryClient]);
  return useQuery({
    queryKey: timecodeKeys.sources,
    queryFn: () => client.timecodeSources(),
    enabled: active,
    staleTime: Infinity,
    select: (sources) => sources.find((s) => s.id === sourceId),
  });
}

/** The internal generator's transport. Failures are toasted; each call resolves to the new status. */
export function useInternalTimecode() {
  const run = useLiveCommand();
  const queryClient = useQueryClient();
  const publish = useCallback(
    (status: TimecodeSourceStatus | undefined) => {
      if (status) {
        queryClient.setQueryData<TimecodeSourceStatus[]>(timecodeKeys.sources, (current) =>
          upsertSource(current, status),
        );
      }
      return status;
    },
    [queryClient],
  );
  return {
    start: useCallback(
      async (options: { frame?: string; rate?: TimecodeRate } = {}) =>
        publish(await run(timecodeInternalStart, options)),
      [run, publish],
    ),
    stop: useCallback(async () => publish(await run(timecodeInternalStop, {})), [run, publish]),
    locate: useCallback(
      async (frame: string) => publish(await run(timecodeInternalLocate, { frame })),
      [run, publish],
    ),
  };
}
