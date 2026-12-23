import {
  BeaconError,
  checkEffect,
  enforceEffectLimits,
  enforceLimits,
  enforceMasterLimit,
  expandPresetEffects,
  presetRefFixtures,
  presetRefsOf,
  resolveGroupFixtures,
} from '@beacon/core';
import type {
  AttributeValues,
  CueRecord,
  EffectInstance,
  FixtureColorModel,
  FixtureValues,
  Group,
  LevelOf,
  LimitHit,
  LimitSet,
  Preset,
  PresetSource,
} from '@beacon/core';
import { deepEqual } from '../undo/doc-json.js';
import { UnlinkTally, unlinkForEdit } from '../playback/unlink.js';
import type { ServerContext } from '../services.js';

/**
 * Holding what a command writes inside the limits (docs/design/limits.md §4). Everything that
 * stores values goes through here: Live's buffer, cues, presets and masters.
 */

/** Everything a check needs besides the values. */
export interface LimitCheck {
  set: LimitSet;
  exempt: boolean;
  source: PresetSource;
  levelOf: LevelOf;
  groups: readonly Group[];
  presets: () => ReadonlyMap<string, Preset>;
  /** An effect no size of which fits stays as it is instead of being refused (Fix). */
  keepUnfit?: boolean;
}

type Values = Readonly<Record<string, AttributeValues | undefined>>;

/** Levels are never colors, so unlinking for a limit needs no color model. */
const NO_COLORS = (): FixtureColorModel => {
  throw new Error('a limit does not change colors');
};

/** Note what a limit did, for the person, the audit log and an AI client. */
export function noteHits(ctx: ServerContext, hits: readonly LimitHit[]): void {
  if (hits.length > 0) ctx.limitHits.push(...hits);
}

/** Refuse a change, naming the rule and why it exists. */
export function refuse(ctx: ServerContext, hits: readonly LimitHit[], what: string): never {
  const refused = hits.map((hit) => ({ ...hit, outcome: 'refused' as const }));
  noteHits(ctx, refused);
  const rules = [...new Set(refused.map((hit) => hit.ruleName))].join(', ');
  const notes = [...new Set(refused.flatMap((hit) => (hit.notes ? [hit.notes] : [])))].join(' ');
  throw new BeaconError('FORBIDDEN', `${what} (limit: ${rules})${notes ? `. ${notes}` : ''}`, {
    details: { limits: [...new Set(refused.map((hit) => hit.ruleId))] },
  });
}

const targetsOf = (fx: Pick<EffectInstance, 'targets'>, groups: readonly Group[]): string[] => [
  ...new Set([
    ...(fx.targets.groupId ? resolveGroupFixtures(fx.targets.groupId, groups) : []),
    ...(fx.targets.fixtureIds ?? []),
  ]),
];

/** Values held inside the limits; a fixture that a preset took past one is unlinked from it. */
export function holdValues(
  check: LimitCheck,
  next: Values,
  before: Values,
): { values: Record<string, AttributeValues>; hits: LimitHit[]; changed: boolean } {
  const hits: LimitHit[] = [];
  const set: Record<string, AttributeValues> = {};
  for (const [fixtureId, own] of Object.entries(next)) {
    if (!own || !check.set.covers(fixtureId)) continue;
    const result = enforceLimits(check.set, {
      fixtureId,
      next: own,
      before: before[fixtureId] ?? {},
      source: check.source,
      levelOf: check.levelOf,
      exempt: check.exempt,
    });
    hits.push(...result.hits);
    if (Object.keys(result.set).length > 0) set[fixtureId] = result.set;
  }
  let values: Record<string, AttributeValues> = {};
  for (const [id, own] of Object.entries(next)) if (own) values[id] = own;
  if (Object.keys(set).length === 0) return { values, hits, changed: false };
  values = unlinkForEdit({
    values,
    effects: [],
    incoming: set,
    // Only the kind of value the limit is about, whatever the show's setting.
    mode: 'type',
    source: check.source,
    colorModel: NO_COLORS,
    tally: new UnlinkTally(),
  }).values;
  for (const [id, own] of Object.entries(set)) values[id] = { ...values[id], ...own };
  return { values, hits, changed: true };
}

/** An effect about to be stored: its swing held inside the limits of the fixtures it runs on. */
export function holdEffect<T extends EffectInstance>(
  ctx: ServerContext,
  check: LimitCheck,
  fx: T,
): T {
  if (check.set.isEmpty) return fx;
  const fixtures = targetsOf(fx, check.groups);
  const { effect, hits } = enforceEffectLimits(check.set, fx, fixtures, check.exempt);
  if (!effect && check.keepUnfit) return fx;
  if (!effect) refuse(ctx, hits, `No level of "${fx.name}" fits every fixture it runs on`);
  noteHits(ctx, hits);
  return effect;
}

/**
 * Effects that presets newly bring along. They run as the preset says, so one that goes past a
 * limit is refused: apply a copy with a smaller size instead.
 */
export function checkPresetEffects(
  ctx: ServerContext,
  check: LimitCheck,
  next: Values,
  before: Values,
): void {
  if (check.set.isEmpty) return;
  const running = (values: Values) => {
    const present = values as FixtureValues;
    const refs = presetRefsOf(present);
    if (refs.size === 0) return [];
    return expandPresetEffects(refs, { presets: check.presets() }, presetRefFixtures(present));
  };
  const was = new Map(running(before).map((p) => [p.effect.id as string, p.effect]));
  for (const { effect } of running(next)) {
    const old = new Set(
      was.has(effect.id) ? targetsOf(was.get(effect.id) as EffectInstance, check.groups) : [],
    );
    const fresh = targetsOf(effect, check.groups).filter((id) => !old.has(id));
    const { breaches } = checkEffect(check.set, effect, fresh);
    if (breaches.length === 0) continue;
    const { hits } = enforceEffectLimits(check.set, effect, fresh, check.exempt);
    if (hits.some((hit) => hit.outcome === 'clamped' || hit.outcome === 'refused')) {
      refuse(ctx, hits, `The effect "${effect.name}" of this preset goes past what is allowed`);
    }
    noteHits(ctx, hits);
  }
}

/** A cue about to be stored. What it already held stays as it was. */
export function holdCue(
  ctx: ServerContext,
  check: LimitCheck,
  cue: CueRecord,
  before: CueRecord | null,
): CueRecord {
  if (check.set.isEmpty) return cue;
  checkPresetEffects(ctx, check, cue.values, before?.values ?? {});
  const { values, hits, changed } = holdValues(check, cue.values, before?.values ?? {});
  noteHits(ctx, hits);
  let effectsChanged = false;
  const effects = cue.effects.map((fx) => {
    const was = before?.effects.find((old) => old.id === fx.id);
    if (was && deepEqual(was, fx)) return fx;
    const held = holdEffect(ctx, check, fx);
    if (held !== fx) effectsChanged = true;
    return held;
  });
  return changed || effectsChanged ? { ...cue, values, effects } : cue;
}

/**
 * A preset about to be stored. What it gives a whole fixture type is held for the limited
 * fixtures of that type by giving them values of their own.
 */
export function holdPreset(
  ctx: ServerContext,
  check: LimitCheck,
  preset: Preset,
  before: Preset | null,
  fixtures: readonly { id: string; profileId: string }[],
): Preset {
  if (check.set.isEmpty) return preset;
  const given = (p: Preset | null): Record<string, AttributeValues> => {
    const byFixture = (p?.values.byFixture ?? {}) as Record<string, AttributeValues>;
    const byProfile = (p?.values.byProfile ?? {}) as Record<string, AttributeValues>;
    const out = { ...byFixture };
    for (const { id, profileId } of fixtures) {
      const own = byProfile[profileId];
      if (own && !(id in out) && check.set.covers(id)) out[id] = own;
    }
    return out;
  };
  const next = given(preset);
  const { values, hits, changed } = holdValues(check, next, given(before));
  noteHits(ctx, hits);
  let effectsChanged = false;
  const effects = preset.effects?.map((fx) => {
    const was = before?.effects?.find((old) => old.id === fx.id);
    // Without targets it is checked where it is applied.
    if ((was && deepEqual(was, fx)) || targetsOf(fx, check.groups).length === 0) return fx;
    const held = holdEffect(ctx, check, fx);
    if (held !== fx) effectsChanged = true;
    return held;
  });
  if (!changed && !effectsChanged) return preset;
  const byFixture: Record<string, AttributeValues> = { ...preset.values.byFixture };
  for (const [id, own] of Object.entries(values)) if (own !== next[id]) byFixture[id] = own;
  return {
    ...preset,
    values: { ...preset.values, byFixture },
    ...(effects ? { effects } : {}),
  };
}

/** A master level about to be set. */
export function holdMaster(ctx: ServerContext, id: string, name: string, level: number): number {
  const { limits } = ctx.services;
  const result = enforceMasterLimit(limits.master(id), name, level, limits.exempt(ctx.actor));
  noteHits(ctx, result.hits);
  return result.level;
}
