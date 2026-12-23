import { LimitSet, complianceSchema, limitsSchema } from '@beacon/core';
import type { Preset } from '@beacon/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { queryKeys } from '../lib/changes.js';
import { limitNotes } from '../lib/limit-note.js';
import { useToast } from '../ui/toast.js';
import { useGroups } from './program.js';
import { retry, useFixtures } from './rig-queries.js';
import { useClient, useTopic } from './session.js';

/** The limits of the open show's venue. */
export function useLimits() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.limits,
    queryFn: () => client.request('GET', '/limits', { schema: limitsSchema }),
    retry,
  });
}

/** What is past a limit now (`limits.manage`). */
export function useCompliance() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.compliance,
    queryFn: () => client.request('GET', '/compliance', { schema: complianceSchema }),
    // Live values and masters change without a change event.
    refetchInterval: 5000,
    retry,
  });
}

export interface AllowedBand {
  min: number;
  max: number;
}

/** What `restrict` limits allow for an attribute on all of these fixtures, or `undefined`. */
export function useAllowedBand(
  fixtureIds: readonly string[],
  attribute: string,
): AllowedBand | undefined {
  const rules = useLimits().data?.rules;
  const fixtures = useFixtures().data;
  const groups = useGroups().data;
  const set = useMemo(
    () =>
      rules && rules.length > 0 && fixtures
        ? new LimitSet({ rules, fixtures, groups: groups ?? [] })
        : null,
    [rules, fixtures, groups],
  );
  if (!set) return undefined;
  let min = 0;
  let max = 1;
  for (const id of fixtureIds) {
    const range = set.allowed(id, attribute);
    if (!range) continue;
    min = Math.max(min, range.min);
    max = Math.min(max, range.max);
  }
  // Fixtures with ranges that do not meet have no level that suits them all: nothing to show.
  return min > max || (min <= 0 && max >= 1) ? undefined : { min, max };
}

/** What a `restrict` limit allows for a master (`grand` or a cuelist id), or `undefined`. */
export function useMasterBand(master: string): AllowedBand | undefined {
  const masters = useLimits().data?.masters;
  const limit = masters?.find((m) => m.id === master);
  if (limit?.mode !== 'restrict') return undefined;
  const band = { min: limit.min ?? 0, max: limit.max ?? 1 };
  return band.min <= 0 && band.max >= 1 ? undefined : band;
}

/** A drag against a limit shows its note once: again only after this long without one. */
const QUIET_MS = 4000;

/** Toasts what limits did to this person's changes. */
export function useLimitNotices(): void {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const seen = useRef(new Map<string, number>());
  useEffect(() => {
    const map = seen.current;
    return () => map.clear();
  }, []);
  useTopic('limits', (notice) => {
    const presets = queryClient.getQueryData<Preset[]>(queryKeys.presets);
    const nameOf = (id: string) => presets?.find((preset) => preset.id === id)?.name ?? null;
    for (const note of limitNotes(t, notice, nameOf)) {
      if (note.key !== null) {
        const now = Date.now();
        const last = seen.current.get(note.key) ?? 0;
        seen.current.set(note.key, now);
        if (now - last < QUIET_MS) continue;
      }
      toast.push({ kind: note.kind, message: note.message });
    }
  });
}
