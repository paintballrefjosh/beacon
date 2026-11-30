import { QueryClient } from '@tanstack/react-query';
import type {
  DefaultOptions,
  InvalidateOptions,
  InvalidateQueryFilters,
  QueryKey,
} from '@tanstack/react-query';

/**
 * A `QueryClient` whose `invalidateQueries` also reaches requests that are already on their way.
 *
 * An invalidation means "the server's data changed": an answer to a request sent before that may
 * hold the old data. TanStack Query cancels and restarts such a request only for a query that
 * already has data and is on screen. In the two other cases it keeps the old request:
 *
 *  - a query still loading for the first time: the refetch joins the request already in flight;
 *  - a query no component watches any more (its panel was hidden mid-request): nothing is
 *    refetched, and the late answer is stored.
 *
 * Both then store the old answer and clear the "invalidated" mark, so it counts as fresh and is
 * never asked for again: the AI Review panel waited forever for a cue the AI had just recorded.
 * Here those requests are cancelled first, so the data is asked for again (at once when it is on
 * screen, else when it is next shown). Every invalidation goes through this: change events, the
 * refetch after one's own command and the refetch after a reconnect.
 */
export class BeaconQueryClient extends QueryClient {
  override invalidateQueries<TQueryKey extends QueryKey = QueryKey>(
    filters?: InvalidateQueryFilters<TQueryKey>,
    options: InvalidateOptions = {},
  ): Promise<void> {
    // `refetchType: 'none'` and `cancelRefetch: false` ask to leave running requests alone.
    if (filters?.refetchType !== 'none' && options.cancelRefetch !== false) {
      for (const query of this.getQueryCache().findAll(filters)) {
        const outOfReach = query.state.data === undefined || query.getObserversCount() === 0;
        if (query.state.fetchStatus !== 'idle' && outOfReach) {
          void query.cancel({ revert: true });
        }
      }
    }
    return super.invalidateQueries(filters, options);
  }
}

/**
 * Cache a value the server pushed that holds the WHOLE answer of a query. A request for it that
 * is still on its way was answered before the push (or will be overtaken by the next one), so it
 * is cancelled first; otherwise its late answer would replace the newer pushed value.
 */
export function setPushedData<T>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  data: T | ((previous: T | undefined) => T),
): void {
  // Cancelling takes effect at once; the promise only says when the old request has let go.
  void queryClient.cancelQueries({ queryKey, exact: true });
  queryClient.setQueryData<T>(queryKey, data as T);
}

/** A query cache for the app (the workspace and the phone remote each make one). */
export function createQueryClient(defaultOptions: DefaultOptions): QueryClient {
  return new BeaconQueryClient({ defaultOptions });
}
