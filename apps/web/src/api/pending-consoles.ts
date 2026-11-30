import { pendingConsolesSchema } from '@beacon/core';
import type { IgnoredConsole, PendingConsole } from '@beacon/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { setPushedData } from './query-client.js';
import { useClient, useCan, useTopic } from './session.js';

export type { IgnoredConsole, PendingConsole };

export const pendingKeys = { all: ['surfaces', 'pending'] as const };

const EMPTY: readonly never[] = [];

/**
 * The MIDI devices that are plugged in but not set up as a control surface (SPEC §12.1), for
 * people who may configure surfaces. Loaded once; the server pushes changes on the `surfaces`
 * topic as devices are plugged and unplugged, so nothing polls.
 */
export function usePendingConsoles(): {
  /** Waiting and not dismissed. */
  waiting: readonly PendingConsole[];
  /** Every dismissal (the device may be unplugged right now). */
  ignored: readonly IgnoredConsole[];
  /** The list has been loaded (a device already there at page load is not "new"). */
  loaded: boolean;
} {
  const client = useClient();
  const can = useCan();
  const allowed = can('surfaces.configure');
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: pendingKeys.all,
    enabled: allowed,
    queryFn: () => client.request('GET', '/surfaces/pending', { schema: pendingConsolesSchema }),
  });
  useTopic('surfaces', (event) => {
    if (!allowed || event.type !== 'pending') return;
    setPushedData(queryClient, pendingKeys.all, {
      consoles: event.consoles,
      ignored: event.ignored,
    });
  });
  const data = allowed ? query.data : undefined;
  return {
    waiting: data ? data.consoles.filter((c) => !c.ignored) : EMPTY,
    ignored: data?.ignored ?? EMPTY,
    loaded: data !== undefined,
  };
}

/** Dismiss a waiting device (`ignored: true`), or take the dismissal back. */
export function useIgnoreConsole() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: IgnoredConsole & { ignored: boolean }) =>
      client.request('PUT', '/surfaces/pending/ignore', {
        body: input,
        schema: pendingConsolesSchema,
      }),
    onSuccess: (data) => queryClient.setQueryData(pendingKeys.all, data),
  });
}
