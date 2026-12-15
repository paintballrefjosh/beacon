import { parseAttributeKey } from '../attributes.js';
import { PRESET_FAMILIES, attributeFamily, sortFamilies } from '../schemas/index.js';
import type {
  AttributeValue,
  AttributeValues,
  EffectInstance,
  Preset,
  PresetFamily,
  PresetUnlinkMode,
} from '../schemas/index.js';

/**
 * Preset links (SPEC §4.6). A fixture that uses a preset holds a reference to it. Changing a
 * value the preset gives unlinks it: the preset's values are copied, and the reference says in
 * `except` which kinds of value it no longer gives. A reference that gives nothing more is
 * removed, or kept with every family in `except` where a tracking cue would otherwise get the
 * reference back from an earlier cue.
 */

export type PresetRef = Extract<AttributeValue, { kind: 'preset' }>;

/** Where presets and fixture profiles are looked up. */
export interface PresetSource {
  preset(id: string): Preset | undefined;
  profileOf(fixtureId: string): string | undefined;
}

const MAX_DEPTH = 8;

/** The family of a stored value (a color intent is Color whatever its key). */
export const valueFamily = (key: string, value: AttributeValue): PresetFamily =>
  value.kind === 'color' ? 'Color' : attributeFamily(parseAttributeKey(key).attribute);

/** Does a reference still give values of `family` (or, for `Effects`, its preset's effects)? */
export const refGives = (ref: PresetRef, family: PresetFamily): boolean =>
  !ref.except?.includes(family);

/** A reference that gives nothing: it only ends one tracked from an earlier cue. */
export const isEndedRef = (value: AttributeValue): boolean =>
  value.kind === 'preset' && PRESET_FAMILIES.every((family) => !refGives(value, family));

const endedRef = (presetId: PresetRef['presetId']): PresetRef => ({
  kind: 'preset',
  presetId,
  except: [...PRESET_FAMILIES],
});

/** The plain values a reference gives a fixture: nested presets resolved, `except` left out. */
export function presetRefValues(
  ref: PresetRef,
  fixtureId: string,
  source: PresetSource,
  depth = 0,
): AttributeValues {
  const preset = depth < MAX_DEPTH ? source.preset(ref.presetId) : undefined;
  if (!preset) return {};
  const profileId = source.profileOf(fixtureId);
  const held =
    (preset.values.byFixture as Record<string, AttributeValues | undefined>)[fixtureId] ??
    (profileId === undefined
      ? undefined
      : (preset.values.byProfile as Record<string, AttributeValues | undefined>)[profileId]);
  const nested: AttributeValues = {};
  const own: AttributeValues = {};
  for (const [key, value] of Object.entries(held ?? {})) {
    if (value.kind === 'preset') {
      Object.assign(nested, presetRefValues(value, fixtureId, source, depth + 1));
    } else own[key] = value;
  }
  if (Object.values(own).some((value) => value.kind === 'color')) {
    for (const [key, value] of Object.entries(nested)) {
      if (valueFamily(key, value) === 'Color') delete nested[key];
    }
  }
  const all = { ...nested, ...own };
  for (const [key, value] of Object.entries(all)) {
    if (!refGives(ref, valueFamily(key, value))) delete all[key];
  }
  return all;
}

const givesEffects = (ref: PresetRef, preset: Preset | undefined): boolean =>
  (preset?.effects?.length ?? 0) > 0 && refGives(ref, 'Effects');

/**
 * Is a fixture still linked through `ref`: does the reference give it anything that is not
 * overridden by a value of its own?
 */
export function isLinked(
  ref: PresetRef,
  values: AttributeValues,
  fixtureId: string,
  source: PresetSource,
): boolean {
  if (givesEffects(ref, source.preset(ref.presetId))) return true;
  return linkedFamilies(ref, values, fixtureId, source).length > 0;
}

/** The kinds of value `ref` gives a fixture that its own values do not override. */
export function linkedFamilies(
  ref: PresetRef,
  values: AttributeValues,
  fixtureId: string,
  source: PresetSource,
): PresetFamily[] {
  const ownColor = Object.values(values).some((value) => value.kind === 'color');
  const families = new Set<PresetFamily>();
  for (const [key, value] of Object.entries(presetRefValues(ref, fixtureId, source))) {
    const family = valueFamily(key, value);
    const own = values[key];
    if ((own && own.kind !== 'preset') || (ownColor && family === 'Color')) continue;
    families.add(family);
  }
  return sortFamilies(families);
}

/** What was unlinked from one preset on one fixture. */
export interface Unlinked {
  presetId: string;
  families: PresetFamily[];
}

export interface UnlinkInput {
  fixtureId: string;
  /** What the cue (or Live) itself holds for the fixture. */
  own: AttributeValues;
  /** What the fixture shows there: `own` over what it tracks. Default: `own`. */
  look?: AttributeValues | undefined;
  /** What a tracking cue gets from the cue before it. */
  inherited?: AttributeValues | undefined;
  /** The kinds of value being changed. */
  touched: ReadonlySet<PresetFamily>;
  mode: PresetUnlinkMode;
  source: PresetSource;
  /** Unlink from this preset only. */
  presetId?: string;
  /** Store a color intent as channel values (SPEC §4.5). Default: keep the intent. */
  colorChannels?: (
    value: Extract<AttributeValue, { kind: 'color' }>,
    key: string,
  ) => AttributeValues;
}

/**
 * Unlink a fixture from the presets that give it values of the `touched` families: the look stays
 * as it is, but from stored values. Returns the new own values (`own` itself when nothing was
 * linked). The change itself is laid over the result by the caller.
 */
export function unlinkPresets(input: UnlinkInput): { own: AttributeValues; unlinked: Unlinked[] } {
  const { fixtureId, touched, mode, source } = input;
  const look = input.look ?? input.own;
  const unlinked: Unlinked[] = [];
  const copied: AttributeValues = {};
  const refs: Record<string, PresetRef | null> = {};
  for (const [key, ref] of Object.entries(look)) {
    if (ref.kind !== 'preset') continue;
    if (input.presetId !== undefined && ref.presetId !== input.presetId) continue;
    const gives = presetRefValues(ref, fixtureId, source);
    const families = new Set(Object.entries(gives).map(([k, v]) => valueFamily(k, v)));
    const hit = [...families].filter((family) => touched.has(family));
    if (hit.length === 0) continue;
    const drop = new Set(mode === 'type' ? hit : families);
    for (const [k, value] of Object.entries(gives)) {
      if (!drop.has(valueFamily(k, value))) continue;
      if (value.kind === 'color' && input.colorChannels) {
        Object.assign(copied, input.colorChannels(value, k));
      } else copied[k] = value;
    }
    const linked = linkedFamilies(ref, look, fixtureId, source).filter((f) => drop.has(f));
    if (linked.length > 0) unlinked.push({ presetId: ref.presetId, families: linked });
    refs[key] = trimRef(ref, drop, families, source, input.inherited?.[key]);
  }
  if (Object.keys(refs).length === 0) return { own: input.own, unlinked };

  const ownColor = Object.values(look).some((value) => value.kind === 'color');
  const own: AttributeValues = {};
  for (const [key, value] of Object.entries(copied)) {
    const set = look[key];
    // A value that already overrode the preset stays what it was.
    if ((set && set.kind !== 'preset') || (ownColor && valueFamily(key, value) === 'Color')) {
      continue;
    }
    own[key] = value;
  }
  for (const [key, value] of Object.entries(input.own)) if (!(key in refs)) own[key] = value;
  for (const [key, ref] of Object.entries(refs)) if (ref) own[key] = ref;
  return { own, unlinked };
}

/** `ref` without the families in `drop`; `null` when nothing is left and nothing must be ended. */
function trimRef(
  ref: PresetRef,
  drop: ReadonlySet<PresetFamily>,
  families: ReadonlySet<PresetFamily>,
  source: PresetSource,
  inherited: AttributeValue | undefined,
): PresetRef | null {
  const except = sortFamilies([...(ref.except ?? []), ...drop]);
  const next: PresetRef = { ...ref, except };
  const gives =
    [...families].some((family) => !drop.has(family)) ||
    givesEffects(next, source.preset(ref.presetId));
  if (gives) return next;
  return inherited?.kind === 'preset' ? endedRef(ref.presetId) : null;
}

/** {@link trimRef} for effects: the reference stops giving its preset's effects. */
export function unlinkRefEffects(
  ref: PresetRef,
  fixtureId: string,
  source: PresetSource,
  inherited?: AttributeValue,
): PresetRef | null {
  const families = new Set(
    Object.entries(presetRefValues(ref, fixtureId, source)).map(([k, v]) => valueFamily(k, v)),
  );
  return trimRef(ref, new Set<PresetFamily>(['Effects']), families, source, inherited);
}

/**
 * The values a cue tracks for one fixture, without those a preset applied in the cue itself
 * gives: the newer preset wins over values changed in an earlier cue.
 */
export function withoutCovered(
  tracked: AttributeValues,
  own: AttributeValues,
  fixtureId: string,
  source: PresetSource,
): AttributeValues {
  let out = tracked;
  for (const ref of Object.values(own)) {
    if (ref.kind !== 'preset' || isEndedRef(ref)) continue;
    const gives = presetRefValues(ref, fixtureId, source);
    const names = new Set(Object.keys(gives).map((key) => parseAttributeKey(key).attribute));
    const color = Object.entries(gives).some(([k, v]) => valueFamily(k, v) === 'Color');
    for (const [key, value] of Object.entries(out)) {
      if (value.kind === 'preset') continue;
      const covered = value.kind === 'color' ? color : names.has(parseAttributeKey(key).attribute);
      if (!covered) continue;
      if (out === tracked) out = { ...tracked };
      delete out[key];
    }
  }
  return out;
}

/**
 * Effects copied from a preset give way where that preset is applied again: the fixtures in
 * `fixtureIds` leave the copies, and a copy with no fixture left is dropped.
 */
export function yieldToPreset<T extends Pick<EffectInstance, 'targets' | 'unlinkedFrom'>>(
  effects: readonly T[],
  presetId: string,
  fixtureIds: ReadonlySet<string>,
): T[] {
  return effects.flatMap((effect) => {
    const targets = effect.targets.fixtureIds;
    if (effect.unlinkedFrom !== presetId || !targets?.some((id) => fixtureIds.has(id))) {
      return [effect];
    }
    const left = targets.filter((id) => !fixtureIds.has(id));
    return left.length === 0
      ? []
      : [{ ...effect, targets: { ...effect.targets, fixtureIds: left } }];
  });
}

/** The presets whose effects a cue's own references start, with the fixtures they start on. */
export function startedPresets(
  values: Readonly<Record<string, AttributeValues | undefined>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [fixtureId, own] of Object.entries(values)) {
    for (const value of Object.values(own ?? {})) {
      if (value.kind !== 'preset' || !refGives(value, 'Effects')) continue;
      const set = out.get(value.presetId) ?? new Set<string>();
      out.set(value.presetId, set.add(fixtureId));
    }
  }
  return out;
}
