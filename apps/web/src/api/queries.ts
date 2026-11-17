import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '../lib/changes.js';
import { useClient } from './session.js';

export function useStatus() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.status, queryFn: () => client.status() });
}

export function useShows() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.shows, queryFn: () => client.listShows() });
}

export function useVenues() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.venues, queryFn: () => client.listVenues() });
}

export function useSnapshots() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.snapshots, queryFn: () => client.listSnapshots() });
}

export function useOutputConfig() {
  const client = useClient();
  return useQuery({ queryKey: queryKeys.outputs, queryFn: () => client.getOutputs() });
}
