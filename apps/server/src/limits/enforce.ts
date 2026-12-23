import {
  BeaconError,
  attributeFamily,
  checkEffect,
  enforceEffectLimits,
  enforceLimits,
  enforceMasterLimit,
  expandPresetEffects,
  keepValues,
  presetRefFixtures,
  presetRefsOf,
  resolveGroupFixtures,
} from '@beacon/core';
import type {
  AttributeValues,
  CueRecord,
  EffectInstance,
  FixtureValues,
  Group,
  LimitHit,
  LimitRig,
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
  rig: LimitRig;
  groups: readonly Group[];
  presets: () => ReadonlyMap<string, Preset>;
  /**
   * Set right what can be (the Fix button): a color becomes the nearest allowed one, and what has
   * nothing to become stays as it is.
   */
  fix?: boolean;
  /** What a fixture shows where a cue or Live says nothing (one color channel of several). */
  under?: (fixtureId: string) => AttributeValues | undefined;
}

type Values = Readonly<Record<string, AttributeValues | undefined>>;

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

/**
 * Values held inside the limits. A fixture that a preset took past a range is unlinked from it, and
 * one that got a color, a function or a typed value that is not allowed keeps what it had.
 * `preset`: these are the values of a preset.
 */
export function holdValues(
  check: LimitCheck,
  next: Values,
  before: Values,
  preset?: { approved: boolean },
): { values: Record<string, AttributeValues>; hits: LimitHit[]; changed: boolean } {
  const hits: LimitHit[] = [];
  const set: Record<string, AttributeValues> = {};
  let values: Record<string, AttributeValues> = {};
  let changed = false;
  for (const [fixtureId, own] of Object.entries(next)) {
    if (!own) continue;
    values[fixtureId] = own;
    if (!check.set.covers(fixtureId)) continue;
    const was = before[fixtureId] ?? {};
    const { source, rig, under } = check;
    const result = enforceLimits(check.set, {
      fixtureId,
      next: own,
      before: was,
      source,
      rig,
      exempt: check.exempt,
      ...(check.fix ? { fix: true } : {}),
      ...(preset ? { preset } : {}),
      ...(under ? { under: () => under(fixtureId) } : {}),
    });
    hits.push(...result.hits);
    if (result.keep.length > 0) {
      const colorModel = rig.colorModel(fixtureId);
      const kept = keepValues({
        fixtureId,
        next: own,
        before: was,
        keys: result.keep,
        source,
        colorModel,
      });
      values[fixtureId] = kept;
      changed = true;
      if (Object.keys(kept).length === 0) delete values[fixtureId];
      if (kept === was) continue;
    }
    if (Object.keys(result.set).length > 0) set[fixtureId] = result.set;
  }
  if (Object.keys(set).length === 0) return { values, hits, changed };
  values = unlinkForEdit({
    values,
    effects: [],
    incoming: set,
    // Only the kind of value the limit is about, whatever the show's setting.
    mode: 'type',
    source: check.source,
    colorModel: (id) => check.rig.colorModel(id),
    tally: new UnlinkTally(),
  }).values;
  for (const [id, own] of Object.entries(set)) {
    const rest = { ...values[id] };
    // Channels take the place of a color stored as a request.
    if (Object.keys(own).some((key) => attributeFamily(key) === 'Color')) {
      for (const [key, value] of Object.entries(rest)) if (value.kind === 'color') delete rest[key];
    }
    values[id] = { ...rest, ...own };
  }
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
  if (!effect && check.fix) return fx;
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
    const { breaches } = checkEffect(check.set, effect, fresh, true);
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
 * The approval of a preset about to be stored: a new one has none, and one that somebody the
 * limits hold changes loses it (docs/design/limits.md §5).
 */
export function withApproval(ctx: ServerContext, preset: Preset, before: Preset | null): Preset {
  if (!before) {
    if (!preset.approved && !preset.approvalLost) return preset;
    const { approved: _approved, approvalLost: _lost, ...rest } = preset;
    return rest;
  }
  if (!before.approved || ctx.services.limits.exempt(ctx.actor)) return preset;
  if (
    deepEqual(preset.values, before.values) &&
    deepEqual(preset.effects ?? [], before.effects ?? [])
  ) {
    return preset;
  }
  const { approved: _approved, ...rest } = preset;
  return { ...rest, approvalLost: { by: ctx.actor.displayName, at: new Date().toISOString() } };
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
  const approved = { approved: preset.approved !== undefined };
  const { values, hits, changed } = holdValues(check, next, given(before), approved);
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
  const profileOf = new Map(fixtures.map((f) => [f.id, f.profileId]));
  const byProfile = preset.values.byProfile as Record<string, AttributeValues | undefined>;
  for (const id of Object.keys(next)) {
    const own = values[id];
    if (own === next[id]) continue;
    // Nothing left: an empty entry keeps what the preset gives its fixture type away from it.
    if (own || byProfile[profileOf.get(id) ?? '']) byFixture[id] = own ?? {};
    else delete byFixture[id];
  }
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
