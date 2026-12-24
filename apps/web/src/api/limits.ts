import {
  LimitSet,
  allowsColor,
  buildLimitRig,
  checkEffect,
  complianceSchema,
  effectFixtures,
  effectsInCues,
  findBreaches,
  isForbidden,
  limitActivityPageSchema,
  limitsSchema,
  trackedInCues,
} from '@beacon/core';
import type {
  AttributeValues,
  Capability,
  Fixture,
  FixtureProfile,
  Group,
  LimitColor,
  LimitRig,
  Preset,
  PresetSource,
  ResolvableCuelist,
} from '@beacon/core';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { queryKeys } from '../lib/changes.js';
import { limitNotes } from '../lib/limit-note.js';
import { useToast } from '../ui/toast.js';
import { useGroups, usePresets } from './program.js';
import { retry, useFixtures, useProfiles } from './rig-queries.js';
import { useClient, useMe, useTopic } from './session.js';

/** The limits of the open show's venue. */
export function useLimits() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.limits,
    queryFn: () => client.request('GET', '/limits', { schema: limitsSchema }),
    retry,
  });
}

/** How many entries of the Compliance page are open: neither fixed nor accepted. */
export function useOpenCompliance(): number {
  const items = useCompliance().data?.items ?? [];
  return items.filter((item) => !item.accepted).length;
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

/** What admins did past a limit in the open show, newest first (`limits.manage`). */
export function useLimitActivity() {
  const client = useClient();
  return useInfiniteQuery({
    queryKey: queryKeys.limitActivity,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      client.request('GET', '/compliance/activity', {
        query: { before: pageParam },
        schema: limitActivityPageSchema,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // The log is searched for these entries: not on every visit to the window.
    refetchOnWindowFocus: false,
    retry,
  });
}

export interface AllowedBand {
  min: number;
  max: number;
}

interface LimitTools {
  groups: readonly Group[];
  presetById: ReadonlyMap<string, Preset>;
  set: LimitSet;
  rig: LimitRig;
  source: PresetSource;
}

/** The limits ready to check values with, or `null` when there are none (or nothing loaded yet). */
function useLimitTools(): LimitTools | null {
  const rules = useLimits().data?.rules;
  const fixtures = useFixtures().data;
  const groups = useGroups().data;
  const profiles = useProfiles().data;
  const presets = usePresets().data;
  const rig = useMemo(() => {
    const fixtureById = new Map<string, Fixture>(fixtures?.map((f) => [f.id, f]));
    const profileById = new Map<string, FixtureProfile>(profiles?.map((p) => [p.id, p]));
    return buildLimitRig(
      (id) => fixtureById.get(id),
      (id) => profileById.get(id),
    );
  }, [fixtures, profiles]);
  const presetById = useMemo(
    () => new Map<string, Preset>(presets?.map((p) => [p.id, p])),
    [presets],
  );
  const source = useMemo<PresetSource>(() => {
    const profileOf = new Map<string, string>(fixtures?.map((f) => [f.id, f.profileId]));
    return { preset: (id) => presetById.get(id), profileOf: (id) => profileOf.get(id) };
  }, [presetById, fixtures]);
  const set = useMemo(
    () =>
      rules && rules.length > 0 && fixtures
        ? new LimitSet({ rules, fixtures, groups: groups ?? [] })
        : null,
    [rules, fixtures, groups],
  );
  return useMemo(
    () => (set ? { set, rig, source, presetById, groups: groups ?? [] } : null),
    [set, rig, source, presetById, groups],
  );
}

const namesOf = (rules: readonly { name: string }[]): string =>
  [...new Set(rules.map((rule) => rule.name))].join(', ');

/** What `restrict` limits allow for an attribute on all of these fixtures, or `undefined`. */
export function useAllowedBand(
  fixtureIds: readonly string[],
  attribute: string,
): AllowedBand | undefined {
  const set = useLimitTools()?.set;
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

export interface ColorLimit {
  /** The names of the limits. */
  names: string;
  /** May every one of the fixtures have this color? */
  allows: (hex: string) => boolean;
  /** The colors the limits name that suit every fixture. */
  offered: readonly LimitColor[];
}

/** What `restrict` limits allow as the color of these fixtures, or `null`. */
export function useColorLimit(fixtureIds: readonly string[]): ColorLimit | null {
  const tools = useLimitTools();
  const key = fixtureIds.join();
  return useMemo(() => {
    if (!tools) return null;
    const held = fixtureIds
      .map((id) => ({ id, rules: tools.set.colorRules(id) }))
      .filter(({ rules }) => rules.length > 0);
    if (held.length === 0) return null;
    const allows = (hex: string) =>
      held.every(({ id, rules }) =>
        allowsColor(
          rules.map((rule) => rule.constraint),
          hex,
          id,
          tools.rig,
        ),
      );
    const rules = held.flatMap((h) => h.rules);
    const byHex = new Map(
      rules
        .flatMap(({ constraint }) => (constraint.kind === 'colors' ? constraint.allowed : []))
        .map((c) => [c.hex.toLowerCase(), c]),
    );
    return {
      names: namesOf(rules),
      allows,
      offered: [...byHex.values()].filter((c) => allows(c.hex)),
    };
    // `key` stands for the fixtures.
  }, [tools, key]);
}

/** Which functions of an attribute limits forbid on these fixtures: the limits' names. */
export function useForbiddenFunctions(
  fixtureIds: readonly string[],
  attribute: string,
): (capability: Pick<Capability, 'name' | 'kind'>) => string | undefined {
  const set = useLimitTools()?.set;
  return ({ name, kind }) => {
    if (!set) return undefined;
    const rules = fixtureIds
      .flatMap((id) => set.holding(id, attribute, 'capabilities'))
      .filter((rule) => isForbidden({ attribute, name, kind }, rule.constraint.forbidden));
    return rules.length > 0 ? namesOf(rules) : undefined;
  };
}

export interface PresetsOnly {
  names: string;
  /** The signed-in person is held by it (not an admin). */
  holds: boolean;
}

/** Set when only presets may set an attribute on every one of these fixtures. */
export function usePresetsOnly(
  fixtureIds: readonly string[],
  attribute: string,
): PresetsOnly | null {
  const set = useLimitTools()?.set;
  const { actor } = useMe();
  if (!set || fixtureIds.length === 0) return null;
  const rules = fixtureIds.map((id) => set.holding(id, attribute, 'presetsOnly'));
  if (rules.some((own) => own.length === 0)) return null;
  return { names: namesOf(rules.flat()), holds: actor.role !== 'admin' };
}

/** The presets that a `restrict` limit would hold back, with the names of the limits. */
export function usePresetMarks(presets: readonly Preset[] | undefined): Map<string, string> {
  const tools = useLimitTools();
  const fixtures = useFixtures().data;
  return useMemo(() => {
    const marks = new Map<string, string>();
    if (!tools || !presets) return marks;
    const covered = (fixtures ?? []).filter((f) => tools.set.covers(f.id));
    for (const preset of presets) {
      const byFixture = preset.values.byFixture as Record<string, AttributeValues | undefined>;
      const byProfile = preset.values.byProfile as Record<string, AttributeValues | undefined>;
      const rules = covered.flatMap((f) => {
        const values = byFixture[f.id] ?? byProfile[f.profileId];
        if (!values) return [];
        return findBreaches(tools.set, {
          ...tools,
          fixtureId: f.id,
          values,
          preset: { approved: preset.approved !== undefined },
        }).flatMap(({ rule }) => (rule.mode === 'restrict' ? [rule] : []));
      });
      for (const effect of preset.effects ?? []) {
        // One without lights of its own runs on those the preset is applied to: any of these.
        const own = effectFixtures(effect, tools.groups);
        const { breaches } = checkEffect(
          tools.set,
          effect,
          own.length > 0 ? own : covered.map((f) => f.id),
          {
            rig: tools.rig,
            preset: { approved: preset.approved !== undefined, category: preset.category },
          },
        );
        rules.push(...breaches.flatMap(({ rule }) => (rule.mode === 'restrict' ? [rule] : [])));
      }
      if (rules.length > 0) marks.set(preset.id, namesOf(rules));
    }
    return marks;
  }, [tools, presets, fixtures]);
}

/** The cues of a list with values past a limit, with the names of the limits. */
export function useCueMarks(list: ResolvableCuelist | undefined): Map<string, string> {
  const tools = useLimitTools();
  return useMemo(() => {
    const marks = new Map<string, string>();
    if (!tools || !list) return marks;
    const under = trackedInCues(list, tools.source);
    const running = effectsInCues(list, tools.source, tools.groups, tools.presetById);
    list.cues.forEach((cue, index) => {
      const rules = Object.entries(cue.values as Record<string, AttributeValues>).flatMap(
        ([fixtureId, values]) =>
          findBreaches(tools.set, {
            ...tools,
            fixtureId,
            values,
            under: () => under(index)(fixtureId),
          }).map(({ rule }) => rule),
      );
      const { effects, under: ground } = running(index);
      for (const { effect, presetId, tracked } of effects) {
        const giver = presetId === undefined ? undefined : tools.presetById.get(presetId);
        const { breaches } = checkEffect(tools.set, effect, effectFixtures(effect, tools.groups), {
          rig: tools.rig,
          under: ground,
          ...(giver
            ? { preset: { approved: giver.approved !== undefined, category: giver.category } }
            : {}),
        });
        for (const { rule } of breaches) {
          if (!tracked || rule.constraint.kind !== 'presetsOnly') rules.push(rule);
        }
      }
      if (rules.length > 0) marks.set(cue.id, namesOf(rules));
    });
    return marks;
  }, [tools, list]);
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
