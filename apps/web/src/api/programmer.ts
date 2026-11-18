import { programmerBufferSchema } from '@beacon/core';
import type { ProgrammerBuffer } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { liveKeys, useLiveFeeds } from './live-feed.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';

/**
 * The caller's own programmer buffer (selection, programmed values, mode, blind target,
 * highlight): `GET /programmer` first, then every change pushed on the `programmer` topic.
 * `undefined` until the first answer.
 */
export function useProgrammer(): ProgrammerBuffer | undefined {
  const client = useClient();
  useLiveFeeds('programmer');
  const query = useQuery({
    queryKey: liveKeys.programmer,
    queryFn: () => client.request('GET', '/programmer', { schema: programmerBufferSchema }),
    retry,
    staleTime: Infinity,
  });
  return query.data;
}
