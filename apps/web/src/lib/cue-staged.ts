import { patchFixtureValues } from '@beacon/core';
import type {
  AttributeValue,
  CueRecord,
  EffectInstance,
  FixtureId,
  FixtureValuesPatch,
} from '@beacon/core';
import { stopEffectsOf } from '../api/effects-contract.js';

/**
 * Edits to a cue that are not saved yet (the cue Edit dialog, SPEC §10.2). Only what the user
 * touched is kept, as differences from the cue: everything else is read from the saved cue as it
 * is now, so a change somebody else makes meanwhile shows up and is never written over. Each entry
 * remembers what the cue held when it was first touched, to tell when somebody else has changed
 * the same thing.
 */
export interface StagedValue {
  fixtureId: string;
  attribute: string;
  /** `null`: take the value out of the cue. */
  value: AttributeValue | null;
  was: AttributeValue | null;
}

export interface StagedContents {
  /** Keyed by fixture and attribute. */
  values: ReadonlyMap<string, StagedValue>;
  /** Ids of the cue's own effects to take out. */
  removedEffects: ReadonlySet<string>;
  /** Effect id -> whether the cue should stop that inherited effect. */
  stops: ReadonlyMap<string, { stop: boolean; was: boolean }>;
}

export const NO_STAGED_CONTENTS: StagedContents = {
  values: new Map(),
  removedEffects: new Set(),
  stops: new Map(),
};

const keyOf = (fixtureId: string, attribute: string) => `${fixtureId}::${attribute}`;

/** Structural equality of two values of a cue (plain JSON; key order does not matter). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => sameValue(left[key], right[key]));
}

const savedValue = (cue: CueRecord, fixtureId: string, attribute: string): AttributeValue | null =>
  cue.values[fixtureId as FixtureId]?.[attribute] ?? null;

/** The staged entries that differ from the saved cue, as a values patch (`null`: none). */
function valuesPatchOf(saved: CueRecord, staged: StagedContents): FixtureValuesPatch | null {
  const set: Record<string, Record<string, AttributeValue>> = {};
  const remove: { fixtureId: FixtureId; attribute: string }[] = [];
  for (const { fixtureId, attribute, value } of staged.values.values()) {
    if (sameValue(savedValue(saved, fixtureId, attribute), value)) continue;
    if (value === null) remove.push({ fixtureId: fixtureId as FixtureId, attribute });
    else (set[fixtureId] ??= {})[attribute] = value;
  }
  const hasSet = Object.keys(set).length > 0;
  if (!hasSet && remove.length === 0) return null;
  return { ...(hasSet ? { set } : {}), ...(remove.length > 0 ? { remove } : {}) };
}

/** The `cue.update` fields that save the staged contents (`{}` when nothing differs). */
export function stagedContentsInput(saved: CueRecord, staged: StagedContents) {
  const valuesPatch = valuesPatchOf(saved, staged);
  const removed = saved.effects.filter((e) => staged.removedEffects.has(e.id)).map((e) => e.id);
  const stops = new Set(stopEffectsOf(saved));
  const add: EffectInstance['id'][] = [];
  const resume: EffectInstance['id'][] = [];
  for (const [id, { stop }] of staged.stops) {
    const effectId = id as EffectInstance['id'];
    if (stop && !stops.has(effectId)) add.push(effectId);
    if (!stop && stops.has(effectId)) resume.push(effectId);
  }
  return {
    ...(valuesPatch ? { valuesPatch } : {}),
    ...(removed.length > 0 ? { effectsPatch: { remove: removed } } : {}),
    ...(add.length > 0 || resume.length > 0
      ? {
          stopEffectsPatch: {
            ...(add.length > 0 ? { add } : {}),
            ...(resume.length > 0 ? { remove: resume } : {}),
          },
        }
      : {}),
  };
}

/** The cue as it will be once the staged contents are saved. */
export function withStagedContents(saved: CueRecord, staged: StagedContents): CueRecord {
  const input = stagedContentsInput(saved, staged);
  if (Object.keys(input).length === 0) return saved;
  const stops = new Set(stopEffectsOf(saved));
  for (const id of input.stopEffectsPatch?.remove ?? []) stops.delete(id);
  for (const id of input.stopEffectsPatch?.add ?? []) stops.add(id);
  const { stopEffects: _stops, ...rest } = saved;
  return {
    ...rest,
    values: input.valuesPatch ? patchFixtureValues(saved.values, input.valuesPatch) : saved.values,
    effects: saved.effects.filter((e) => !staged.removedEffects.has(e.id)),
    ...(stops.size > 0 ? { stopEffects: [...stops] } : {}),
  } as CueRecord;
}

/**
 * Stage an edit of the values table, given as the patch `cue.update` would take. Removing a whole
 * fixture removes the values the user can see now, so one somebody adds later survives.
 */
export function stageValues(
  saved: CueRecord,
  staged: StagedContents,
  patch: FixtureValuesPatch,
): StagedContents {
  const shown = withStagedContents(saved, staged);
  const values = new Map(staged.values);
  const put = (fixtureId: string, attribute: string, value: AttributeValue | null) => {
    const key = keyOf(fixtureId, attribute);
    const current = savedValue(saved, fixtureId, attribute);
    if (sameValue(current, value)) {
      values.delete(key);
      return;
    }
    const was = values.get(key)?.was;
    values.set(key, { fixtureId, attribute, value, was: was === undefined ? current : was });
  };
  for (const { fixtureId, attribute } of patch.remove ?? []) {
    const attributes =
      attribute === undefined ? Object.keys(shown.values[fixtureId] ?? {}) : [attribute];
    for (const name of attributes) put(fixtureId, name, null);
  }
  for (const [fixtureId, own] of Object.entries(patch.set ?? {})) {
    for (const [attribute, value] of Object.entries(own ?? {})) put(fixtureId, attribute, value);
  }
  return { ...staged, values };
}

/** Stage a change of the Effects list, given as the new lists the effect rows produce. */
export function stageEffects(
  saved: CueRecord,
  staged: StagedContents,
  change: { effects?: readonly EffectInstance[]; stopEffects?: readonly string[] },
): StagedContents {
  const shown = withStagedContents(saved, staged);
  let { removedEffects, stops } = staged;
  if (change.effects) {
    const kept = new Set(change.effects.map((e) => e.id));
    removedEffects = new Set([
      ...removedEffects,
      ...shown.effects.filter((e) => !kept.has(e.id)).map((e) => e.id),
    ]);
  }
  if (change.stopEffects) {
    const next = new Set(change.stopEffects);
    const before = new Set<string>(stopEffectsOf(shown));
    const savedStops = new Set<string>(stopEffectsOf(saved));
    const map = new Map(stops);
    for (const id of new Set([...next, ...before])) {
      const stop = next.has(id);
      if (stop === before.has(id)) continue;
      if (stop === savedStops.has(id)) map.delete(id);
      else map.set(id, { stop, was: map.get(id)?.was ?? savedStops.has(id) });
    }
    stops = map;
  }
  return { ...staged, removedEffects, stops };
}

/** How many staged values and stops somebody else has changed since the user touched them. */
export function contentsConflicts(saved: CueRecord, staged: StagedContents): number {
  let count = 0;
  for (const { fixtureId, attribute, value, was } of staged.values.values()) {
    const current = savedValue(saved, fixtureId, attribute);
    if (!sameValue(current, was) && !sameValue(current, value)) count++;
  }
  const stops = new Set<string>(stopEffectsOf(saved));
  for (const [id, { stop, was }] of staged.stops) {
    if (stops.has(id) !== was && stops.has(id) !== stop) count++;
  }
  return count;
}

/** What is still staged after `saved` was written: anything touched again since stays. */
export function withoutSaved(staged: StagedContents, saved: StagedContents): StagedContents {
  return {
    values: new Map([...staged.values].filter(([key, v]) => saved.values.get(key) !== v)),
    removedEffects: new Set(
      [...staged.removedEffects].filter((id) => !saved.removedEffects.has(id)),
    ),
    stops: new Map([...staged.stops].filter(([id, v]) => saved.stops.get(id) !== v)),
  };
}
