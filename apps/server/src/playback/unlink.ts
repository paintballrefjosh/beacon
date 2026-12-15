import {
  expandPresetEffects,
  newId,
  presetRefFixtures,
  resolveColorChannels,
  resolveCuelist,
  lookToValues,
  refGives,
  sortFamilies,
  unlinkPresets,
  unlinkRefEffects,
  valueFamily,
  withoutCovered,
} from '@beacon/core';
import type {
  AttributeValue,
  AttributeValues,
  CuelistWithCues,
  EffectId,
  EffectInstance,
  FixtureColorModel,
  Preset,
  PresetFamily,
  PresetSource,
  PresetUnlinked,
  PresetUnlinkMode,
} from '@beacon/core';

/**
 * Unlinking from presets on an edit (SPEC §4.6): what `unlinkPresets` does for one fixture, for
 * a whole cue or the Live buffer, with the effects of the presets and a tally for the note the
 * user gets.
 */

export type ValuesByFixture = Readonly<Record<string, AttributeValues | undefined>>;

/** Counts what an edit unlinked, per preset. */
export class UnlinkTally {
  readonly #presets = new Map<string, { families: Set<PresetFamily>; fixtures: Set<string> }>();

  add(presetId: string, families: readonly PresetFamily[], fixtureId: string): void {
    const entry = this.#presets.get(presetId) ?? { families: new Set(), fixtures: new Set() };
    for (const family of families) entry.families.add(family);
    entry.fixtures.add(fixtureId);
    this.#presets.set(presetId, entry);
  }

  /** The `unlinked` part of a command output: absent when nothing was unlinked. */
  output(lookup: (id: string) => Preset | undefined): { unlinked?: PresetUnlinked[] } {
    if (this.#presets.size === 0) return {};
    return {
      unlinked: [...this.#presets].map(([presetId, { families, fixtures }]) => ({
        presetId: presetId as PresetUnlinked['presetId'],
        name: lookup(presetId)?.name ?? '',
        families: sortFamilies(families),
        fixtures: fixtures.size,
      })),
    };
  }
}

export interface UnlinkEdit {
  /** What the cue (or Live) itself holds. */
  values: ValuesByFixture;
  /** The effects it holds itself. */
  effects: readonly EffectInstance[];
  /** What a tracking cue gets from the cue before it. */
  inherited?: ValuesByFixture;
  /** The values about to be laid over it. */
  incoming: ValuesByFixture;
  mode: PresetUnlinkMode;
  source: PresetSource;
  colorModel: (fixtureId: string) => FixtureColorModel;
  tally: UnlinkTally;
}

/** What a fixture shows: its own values over what it tracks. */
export const lookOf = (
  values: ValuesByFixture,
  inherited: ValuesByFixture,
  fixtureId: string,
  source: PresetSource,
): AttributeValues => {
  const own = values[fixtureId] ?? {};
  const tracked = inherited[fixtureId];
  return tracked ? { ...withoutCovered(tracked, own, fixtureId, source), ...own } : own;
};

/** The kinds of value an edit changes (a preset reference changes none by itself). */
export function touchedFamilies(incoming: AttributeValues): Set<PresetFamily> {
  const out = new Set<PresetFamily>();
  for (const [key, value] of Object.entries(incoming)) {
    if (value.kind !== 'preset') out.add(valueFamily(key, value));
  }
  return out;
}

/** Unlink every fixture of `incoming` from the presets that give what it changes. */
export function unlinkForEdit(edit: UnlinkEdit): {
  values: Record<string, AttributeValues>;
  effects: EffectInstance[];
} {
  const { inherited = {}, source, mode, tally } = edit;
  const values: Record<string, AttributeValues> = {};
  for (const [id, own] of Object.entries(edit.values)) if (own) values[id] = own;
  const presetsWithEffects = new Set<string>();
  for (const [fixtureId, incoming] of Object.entries(edit.incoming)) {
    const touched = incoming ? touchedFamilies(incoming) : new Set<PresetFamily>();
    if (touched.size === 0) continue;
    const own = values[fixtureId] ?? {};
    const look = lookOf(values, inherited, fixtureId, source);
    const result = unlinkPresets({
      fixtureId,
      own,
      look,
      inherited: inherited[fixtureId],
      touched,
      mode,
      source,
      colorChannels: (value, key) => colorChannels(value, key, edit.colorModel(fixtureId)),
    });
    for (const { presetId, families } of result.unlinked) {
      tally.add(presetId, families, fixtureId);
      if (mode === 'preset') presetsWithEffects.add(presetId);
    }
    if (result.own !== own) values[fixtureId] = result.own;
  }
  let effects = [...edit.effects];
  for (const presetId of presetsWithEffects) {
    const copied = copyPresetEffects({ presetId, values, inherited, source });
    if (copied.effects.length === 0) continue;
    Object.assign(values, copied.values);
    for (const id of copied.emptied) delete values[id];
    effects = [...effects, ...copied.effects];
  }
  return { values, effects };
}

export function colorChannels(
  value: Extract<AttributeValue, { kind: 'color' }>,
  key: string,
  model: FixtureColorModel,
): AttributeValues {
  const cell = /\.(\d+)$/.exec(key)?.[1];
  const channels = resolveColorChannels(
    value.color,
    model,
    cell === undefined ? undefined : Number(cell),
  );
  return Object.fromEntries(
    Object.entries(channels).map(([name, level]) => [name, { kind: 'raw' as const, value: level }]),
  );
}

/**
 * Take over the effects a preset runs in a cue (or Live): copies that no longer follow the
 * preset, on all the fixtures they run on, so the pattern across them stays whole.
 */
export function copyPresetEffects(input: {
  presetId: string;
  values: ValuesByFixture;
  inherited?: ValuesByFixture;
  source: PresetSource;
  /** Take them over for these fixtures only; the others keep following the preset. */
  only?: readonly string[];
}): {
  /** The copies, each with the id it ran under (`presetId:effectId`). */
  effects: EffectInstance[];
  ranAs: string[];
  /** The changed own values of the fixtures. */
  values: Record<string, AttributeValues>;
  /** Fixtures left with no value of their own. */
  emptied: string[];
  /** The fixtures taken over. */
  fixtures: string[];
  /** Does one of the effects name its fixtures itself? */
  ownTargets: boolean;
} {
  const { presetId, inherited = {}, source } = input;
  const look: Record<string, AttributeValues> = {};
  for (const id of new Set([...Object.keys(inherited), ...Object.keys(input.values)])) {
    look[id] = lookOf(input.values, inherited, id, source);
  }
  const only = input.only && new Set(input.only);
  const fixtures = (presetRefFixtures(look).get(presetId) ?? []).filter(
    (id) => !only || only.has(id),
  );
  const running = expandPresetEffects(
    new Map([[presetId, true]]),
    { presets: { get: (id: string) => source.preset(id) } as ReadonlyMap<string, Preset> },
    new Map([[presetId, fixtures]]),
  );
  const changed: Record<string, AttributeValues> = {};
  const emptied: string[] = [];
  if (fixtures.length === 0) {
    return { effects: [], ranAs: [], values: changed, emptied, fixtures, ownTargets: false };
  }
  for (const fixtureId of running.length > 0 ? fixtures : []) {
    const own: AttributeValues = { ...input.values[fixtureId] };
    for (const [key, ref] of Object.entries(look[fixtureId] ?? {})) {
      if (ref.kind !== 'preset' || ref.presetId !== presetId || !refGives(ref, 'Effects')) continue;
      const next = unlinkRefEffects(ref, fixtureId, source, inherited[fixtureId]?.[key]);
      if (next) own[key] = next;
      else delete own[key];
    }
    if (Object.keys(own).length > 0) changed[fixtureId] = own;
    else emptied.push(fixtureId);
  }
  return {
    effects: running.map(({ effect }) => ({
      ...structuredClone(effect),
      id: newId<EffectId>(),
      unlinkedFrom: presetId as NonNullable<EffectInstance['unlinkedFrom']>,
    })),
    ranAs: running.map(({ effect }) => effect.id as string),
    values: changed,
    emptied,
    fixtures,
    ownTargets: running.some((p) => p.fixtureIds === undefined),
  };
}

/** What a cue tracks from the cues before it: nothing for a blocked cue. */
export function inheritedValues(
  list: CuelistWithCues,
  cueId: string,
  source: PresetSource,
): Record<string, AttributeValues> {
  const index = list.cues.findIndex((cue) => cue.id === cueId);
  if (index < 1 || list.cues[index]?.mode === 'blocked') return {};
  const before = resolveCuelist(list, { upTo: index - 1, unrecorded: false, presets: source });
  const out: Record<string, AttributeValues> = {};
  for (const [id, look] of Object.entries(before.cues[index - 1]?.look ?? {})) {
    out[id] = lookToValues(look);
  }
  return out;
}

/**
 * Does the cue already hold every value being changed as its own, with no preset behind it? Then
 * there is nothing to unlink: a fader drag sends many edits, and only its first one has to look
 * at the cues before this one.
 */
export function alreadyOwn(own: AttributeValues | undefined, incoming: AttributeValues): boolean {
  if (!own || Object.values(own).some((value) => value.kind === 'preset')) return false;
  const families = new Set(Object.entries(own).map(([key, value]) => valueFamily(key, value)));
  return Object.entries(incoming).every(
    ([key, value]) =>
      value.kind === 'preset' || (value.kind === 'color' ? families.has('Color') : key in own),
  );
}
