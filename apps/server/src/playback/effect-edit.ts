import {
  BeaconError,
  findEffectOverlaps,
  newId,
  presetRefValues,
  resolveGroupFixtures,
  unlinkPresets,
  valueFamily,
} from '@beacon/core';
import type {
  AttributeValues,
  EffectId,
  EffectInstance,
  FixtureColorModel,
  FixtureId,
  PresetFamily,
  PresetSource,
  PresetUnlinkMode,
} from '@beacon/core';
import { colorChannels, copyPresetEffects, lookOf } from './unlink.js';
import type { CompiledShow } from './program-service.js';
import type { UnlinkTally, ValuesByFixture } from './unlink.js';

/**
 * Refuse `candidates` that would drive a channel one of `others` already drives (a second color
 * effect on a fixture with a color wave). Effects on different attributes of a fixture coexist,
 * and an effect replacing one with its id is not a conflict.
 */
export function assertNoOverlap(
  compiled: CompiledShow,
  candidates: readonly EffectInstance[],
  others: readonly EffectInstance[],
): void {
  const ids = new Set(candidates.map((fx) => fx.id as string));
  const overlaps = findEffectOverlaps(
    candidates,
    others.filter((fx) => !ids.has(fx.id)),
    compiled.ctx,
  );
  const first = overlaps[0];
  if (!first) return;
  const fixture = compiled.ctx.fixtures.get(first.fixtureId)?.name ?? first.fixtureId;
  const fixtureIds = [...new Set(overlaps.map((o) => o.fixtureId))];
  throw BeaconError.conflict(
    `"${first.candidate.name}" drives attributes that "${first.other.name}" already drives on ` +
      `${fixture}` +
      (fixtureIds.length > 1 ? ` and ${fixtureIds.length - 1} more` : '') +
      '. Remove that effect first, or choose different attributes.',
    { fixtureIds, effects: overlaps.map((o) => [o.candidate.id, o.other.id]) },
  );
}

/** The fixtures an effect's targets mean, in the order it spreads over them. */
export function targetFixtures(
  targets: EffectInstance['targets'],
  compiled: CompiledShow,
): string[] {
  const { groups } = compiled.ctx;
  const ids = targets.groupId ? resolveGroupFixtures(targets.groupId, groups) : [];
  return [...new Set([...ids, ...(targets.fixtureIds ?? [])])];
}

/** What a cue (or Live) holds and plays, as far as editing its effects goes. */
export interface EffectEditState {
  values: ValuesByFixture;
  /** The effects it holds itself. */
  effects: readonly EffectInstance[];
  /** The effects that play, its own and tracked ones, without those of presets. */
  playing: readonly EffectInstance[];
  /** Ids of the effects a tracking cue gets from the cue before it. */
  tracked?: ReadonlySet<string>;
  inherited?: ValuesByFixture;
}

export interface EffectEditOptions {
  mode: PresetUnlinkMode;
  source: PresetSource;
  colorModel: (fixtureId: string) => FixtureColorModel;
  /** The fixtures an effect's targets mean, in order (groups resolved). */
  fixturesOf: (targets: EffectInstance['targets']) => string[];
  tally: UnlinkTally;
}

export interface EffectEditResult {
  values: Record<string, AttributeValues>;
  effects: EffectInstance[];
  /** Tracked effects that must stop here. */
  stop: string[];
  /** The changed effect as stored; `null` after a removal. */
  stored: EffectInstance | null;
}

/**
 * Change (`next`) or remove (`next: null`) one effect that plays in a cue or in Live, from there
 * on (SPEC §6): an effect of its own in place, a tracked one by storing it here under the same
 * id, and one a preset gives by copying the preset's effects, which unlinks them. With `only`, the
 * change is split off for those fixtures and the rest keep the effect as it was. Returns `null`
 * when no effect with that id plays.
 */
export function editEffect(
  state: EffectEditState,
  effectId: string,
  next: EffectInstance | null,
  only: readonly string[] | undefined,
  options: EffectEditOptions,
): EffectEditResult | null {
  const { fixturesOf } = options;
  let values: Record<string, AttributeValues> = {};
  for (const [id, own] of Object.entries(state.values)) if (own) values[id] = own;
  let effects = [...state.effects];
  let found = state.playing.find((fx) => fx.id === effectId);
  let chosen = only;
  if (!found) {
    const taken = takeOver(state, effectId, only, options);
    if (!taken) return null;
    ({ values, found } = taken);
    effects = [...effects, ...taken.copies];
    if (taken.split) chosen = undefined;
  }
  const effect = found;

  const put = (fx: EffectInstance): EffectInstance => {
    const at = effects.findIndex((other) => other.id === fx.id);
    if (at < 0) effects.push(fx);
    else effects[at] = fx;
    return fx;
  };
  const from = effect.unlinkedFrom ? { unlinkedFrom: effect.unlinkedFrom } : {};
  const changed = (id: EffectId, targets: EffectInstance['targets']): EffectInstance => {
    const { unlinkedFrom: _given, ...settings } = next as EffectInstance;
    return { ...settings, ...from, id, targets };
  };

  if (chosen) {
    const wanted = new Set(chosen);
    const all = fixturesOf(effect.targets);
    const inside = all.filter((id) => wanted.has(id));
    const rest = all.filter((id) => !wanted.has(id));
    if (inside.length === 0) {
      throw BeaconError.conflict(`"${effect.name}" does not play on those fixtures`);
    }
    if (rest.length > 0) {
      put({ ...effect, targets: { fixtureIds: rest as FixtureId[] } });
      const stored = next
        ? put(changed(newId<EffectId>(), { fixtureIds: inside as FixtureId[] }))
        : null;
      return { values, effects, stop: [], stored };
    }
  }

  if (!next) {
    return {
      values,
      effects: effects.filter((fx) => fx.id !== effect.id),
      stop: state.tracked?.has(effect.id) ? [effect.id] : [],
      stored: null,
    };
  }
  const given = next.targets;
  const aimed = given.groupId !== undefined || (given.fixtureIds?.length ?? 0) > 0;
  const targets =
    only || !aimed
      ? effect.targets
      : // A copy of a preset's effect lists its fixtures, so applying the preset again can take over.
        effect.unlinkedFrom
        ? { fixtureIds: fixturesOf(given) as FixtureId[] }
        : given;
  return { values, effects, stop: [], stored: put(changed(effect.id, targets)) };
}

/** Copy the effects of the preset that gives the effect `effectId`, unlinking them. */
function takeOver(
  state: EffectEditState,
  effectId: string,
  only: readonly string[] | undefined,
  options: EffectEditOptions,
): {
  values: Record<string, AttributeValues>;
  copies: EffectInstance[];
  found: EffectInstance;
  /** The copies already cover just the fixtures of `only`; the rest still follow the preset. */
  split: boolean;
} | null {
  const { source, mode, tally } = options;
  const { inherited = {} } = state;
  const fixtures = new Set([...Object.keys(inherited), ...Object.keys(state.values)]);
  const presetIds = new Set<string>();
  for (const id of fixtures) {
    for (const value of Object.values(lookOf(state.values, inherited, id, source))) {
      if (value.kind === 'preset') presetIds.add(value.presetId);
    }
  }
  for (const presetId of presetIds) {
    const input = { presetId, values: state.values, inherited, source };
    let copied = copyPresetEffects(input);
    const at = copied.ranAs.indexOf(effectId);
    if (at < 0) continue;
    // An effect with targets of its own runs on those whoever uses the preset: it is copied whole.
    const split = only !== undefined && !copied.ownTargets;
    if (split) {
      copied = copyPresetEffects({ ...input, only });
      if (copied.fixtures.length === 0) {
        throw BeaconError.conflict('The effect does not play on those fixtures');
      }
    }
    const values: Record<string, AttributeValues> = {};
    for (const [id, own] of Object.entries(state.values)) if (own) values[id] = own;
    Object.assign(values, copied.values);
    for (const id of copied.emptied) delete values[id];
    for (const fixtureId of copied.fixtures) {
      tally.add(presetId, ['Effects'], fixtureId);
      if (mode !== 'preset') continue;
      const own = values[fixtureId] ?? {};
      const look = lookOf(values, inherited, fixtureId, source);
      const touched = new Set<PresetFamily>();
      for (const ref of Object.values(look)) {
        if (ref.kind !== 'preset' || ref.presetId !== presetId) continue;
        for (const [key, value] of Object.entries(presetRefValues(ref, fixtureId, source))) {
          touched.add(valueFamily(key, value));
        }
      }
      const result = unlinkPresets({
        fixtureId,
        own,
        look,
        inherited: inherited[fixtureId],
        touched,
        mode,
        source,
        presetId,
        colorChannels: (value, key) => colorChannels(value, key, options.colorModel(fixtureId)),
      });
      for (const { families } of result.unlinked) tally.add(presetId, families, fixtureId);
      if (Object.keys(result.own).length > 0) values[fixtureId] = result.own;
    }
    return { values, copies: copied.effects, found: copied.effects[at] as EffectInstance, split };
  }
  return null;
}
