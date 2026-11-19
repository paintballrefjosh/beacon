import { useQuery } from '@tanstack/react-query';
import { programmerWithEffectsSchema } from './effects-contract.js';
import type { ProgrammerWithEffects } from './effects-contract.js';
import { liveKeys, useLiveFeeds } from './live-feed.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';

/**
 * The caller's own programmer buffer (selection, programmed values, mode, blind target,
 * highlight, effects): `GET /programmer` first, then every change pushed on the `programmer` topic.
 * `undefined` until the first answer.
 */
export function useProgrammer(): ProgrammerWithEffects | undefined {
  const client = useClient();
  useLiveFeeds('programmer');
  const query = useQuery({
    queryKey: liveKeys.programmer,
    queryFn: () => client.request('GET', '/programmer', { schema: programmerWithEffectsSchema }),
    retry,
    staleTime: Infinity,
  });
  return query.data;
}
