import { BeaconError } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useClient } from './session.js';

/** Query keys of the Planning Center read side (`GET /integrations/pco...`). */
export const pcoKeys = {
  all: ['pco'] as const,
  status: ['pco', 'status'] as const,
  serviceTypes: ['pco', 'service-types'] as const,
  plans: (serviceTypeId: string, future: boolean) =>
    ['pco', 'plans', serviceTypeId, future] as const,
  items: (serviceTypeId: string, planId: string) =>
    ['pco', 'items', serviceTypeId, planId] as const,
};

/** Planning Center errors are answers (token rejected, rate limited): do not retry them. */
const retry = (count: number, error: unknown): boolean => !BeaconError.is(error) && count < 1;

/** The connection status: `{ configured, appId, lastTest }`, never the secret. */
export function usePcoStatus(enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: pcoKeys.status,
    queryFn: () => client.pcoStatus(),
    enabled,
    retry,
  });
}

/** The service types of the connected Planning Center account. */
export function usePcoServiceTypes(enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: pcoKeys.serviceTypes,
    queryFn: () => client.pcoServiceTypes(),
    enabled,
    retry,
    staleTime: 60_000,
  });
}

/** Upcoming plans of a service type (`future`), or the most recent ones. */
export function usePcoPlans(serviceTypeId: string | null, future: boolean) {
  const client = useClient();
  return useQuery({
    queryKey: pcoKeys.plans(serviceTypeId ?? '', future),
    queryFn: () => client.pcoPlans(serviceTypeId ?? '', { future, limit: 25 }),
    enabled: serviceTypeId !== null,
    retry,
    staleTime: 30_000,
  });
}

/** The items of one plan. */
export function usePcoPlanItems(serviceTypeId: string | null, planId: string | null) {
  const client = useClient();
  return useQuery({
    queryKey: pcoKeys.items(serviceTypeId ?? '', planId ?? ''),
    queryFn: () => client.pcoPlanItems(serviceTypeId ?? '', planId ?? ''),
    enabled: serviceTypeId !== null && planId !== null,
    retry,
    staleTime: 30_000,
  });
}

/** What went wrong talking to Planning Center, for choosing the words and the next step. */
export type PcoFailure =
  | { kind: 'notConfigured' }
  | { kind: 'tokenRejected' }
  | { kind: 'rateLimited'; retryAfterSec: number | null }
  | { kind: 'other' };

/** Classify an error from a `pco.*` command or a `/integrations/pco` read. */
export function pcoFailure(error: unknown): PcoFailure {
  if (!BeaconError.is(error)) return { kind: 'other' };
  const kind = error.details?.['pco'];
  if (kind === 'not_configured') return { kind: 'notConfigured' };
  if (kind === 'auth') return { kind: 'tokenRejected' };
  if (error.code === 'RATE_LIMITED') {
    const seconds = error.details?.['retryAfterSec'];
    return { kind: 'rateLimited', retryAfterSec: typeof seconds === 'number' ? seconds : null };
  }
  return { kind: 'other' };
}
