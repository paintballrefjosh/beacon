import { useQuery } from '@tanstack/react-query';
import { useCallback, useRef } from 'react';
import { measureServerOffset } from '../lib/clock.js';
import { useClient } from './session.js';

/** Re-measure now and then: a device clock drifts. */
const REFRESH_MS = 5 * 60_000;

export type ClockSource = 'server' | 'local';

/**
 * The current time. When the server answered (`GET /status` carries its `serverTime`), this is
 * the device clock corrected by the measured offset, so every screen in the room shows the
 * server's second; until then, or when the server cannot be reached, it is the device clock.
 */
export function useServerClock(): { now: () => number; source: ClockSource } {
  const client = useClient();
  const offset = useQuery({
    queryKey: ['server-clock'],
    queryFn: () => measureServerOffset(async () => (await client.status()).serverTime),
    staleTime: REFRESH_MS,
    refetchInterval: REFRESH_MS,
    retry: 1,
  });
  const offsetRef = useRef(0);
  offsetRef.current = offset.data ?? 0;
  const now = useCallback(() => Date.now() + offsetRef.current, []);
  return { now, source: offset.data === undefined ? 'local' : 'server' };
}
