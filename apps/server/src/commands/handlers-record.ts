import {
  BeaconError,
  cueInsert,
  cueNumberToHundredths,
  cueRecord,
  cueRecordSchema,
  cueUpdateFromProgrammer,
  lookToValues,
  mergeKeyedValues,
  newId,
  normalizeCueNumber,
  PRESET_FAMILIES,
  presetRecordFromOutput,
  presetRecordFromProgrammer,
  presetSchema,
  programmerCommitBlind,
  resolveCueState,
  suggestCueNumber,
} from '@beacon/core';
import type {
  AttributeValue,
  AttributeValues,
  CommandRegistry,
  CueId,
  CueRecord,
  EffectInstance,
  FixtureValues,
  Preset,
  PresetFamily,
} from '@beacon/core';
import {
  expandPresetRefs,
  inFamilies,
  isEmptyValues,
  mergeEffectsById,
  mergeFixtureValues,
} from '../playback/values.js';
import { readOutputValues } from '../playback/output-values.js';
import type { ServerContext } from '../services.js';
import { savePreset } from './handlers-program.js';
import {
  assertFixturesExist,
  assertValuesValid,
  openProgramSession,
  writerFor,
} from './program-support.js';
import type { ProgramSession } from './program-support.js';

type RecordAs = 'reference' | 'values';

/** The pieces recording needs: the caller's programmer values plus lookups. */
interface Source {
  values: FixtureValues;
  /** The programmer's effects (copies). */
  effects: EffectInstance[];
  profileOf: (fixtureId: string) => string | undefined;
  lookup: (presetId: string) => Preset | undefined;
}

function sourceOf(
  ctx: ServerContext,
  s: ProgramSession,
  extraFixtures: Iterable<string> = [],
): Source {
  const values = structuredClone(ctx.services.programmer.values(ctx.actor)) as FixtureValues;
  const effects = structuredClone([...ctx.services.programmer.effects(ctx.actor)]);
  const ids = new Set([...Object.keys(values), ...extraFixtures]);
  const fixtures = s.rig.fixturesByIds([...ids]);
  const cache = new Map<string, Preset | undefined>();
  return {
    values,
    effects,
    profileOf: (id) => fixtures.get(id)?.profileId,
    lookup: (id) => {
      if (!cache.has(id)) cache.set(id, s.program.preset(id));
      return cache.get(id);
    },
  };
}

function expandAll(values: FixtureValues, source: Source): FixtureValues {
  const out: Record<string, AttributeValues> = {};
  for (const fixtureId of Object.keys(values)) {
    const expanded = expandPresetRefs(
      (values as Record<string, AttributeValues>)[fixtureId] as AttributeValues,
      fixtureId,
      source.profileOf(fixtureId),
      source.lookup,
    );
    if (Object.keys(expanded).length > 0) out[fixtureId] = expanded;
  }
  return out;
}

/** Clear the programmer per the `clearProgrammer` flag or the server setting. */
function afterRecord(ctx: ServerContext, clear: boolean | undefined): void {
  const { services } = ctx;
  const doClear = clear ?? services.system.settings.get('programmer.clearAfterRecord');
  if (!doClear) return;
  // The recompile of the new cue is about to be scheduled by `show.changes`; tell the service
  // now so the programmer output waits for it instead of flashing back to the old look.
  services.program.invalidate();
  services.programmer.clearAfterRecord(ctx.actor);
}

const cueLabel = (c: Pick<CueRecord, 'number' | 'name'>): string =>
  c.name ? `cue ${c.number} "${c.name}"` : `cue ${c.number}`;

function requireCue(s: ProgramSession, id: string): CueRecord {
  const cue = s.program.cue(id);
  if (!cue) throw BeaconError.notFound('Cue not found', { cueId: id });
  return cue;
}

function requireNonEmpty(source: Source, values: FixtureValues, what: string): void {
  if (isEmptyValues(values) && source.effects.length === 0) {
    throw BeaconError.conflict(`The programmer is empty: there is nothing to record ${what}`);
  }
}

/** The full look the cuelist is playing now, as plain values (a blocked cue's snapshot). */
function activeLook(ctx: ServerContext, s: ProgramSession, cuelistId: string): FixtureValues {
  const { services } = ctx;
  const activeId = services.playback.activeCueOf(cuelistId);
  if (!activeId) return {};
  const compiled = services.program.ensureFresh();
  const list = s.program.cuelistWithCues(cuelistId);
  if (!compiled || !list || !list.cues.some((c) => c.id === activeId)) return {};
  const state = resolveCueState(list, activeId, compiled.ctx);
  if (!state) return {};
  const out: Record<string, AttributeValues> = {};
  for (const [fixtureId, look] of Object.entries(state.look)) {
    const values = lookToValues(look);
    if (Object.keys(values).length > 0) out[fixtureId] = values;
  }
  return out;
}

/**
 * The effects the cuelist's active cue runs (its own and tracked ones, not those of FX presets,
 * which come back through the preset references in its values): a new blocked cue is a full
 * snapshot, so it keeps them like it keeps the values.
 */
function activeEffects(ctx: ServerContext, s: ProgramSession, cuelistId: string): EffectInstance[] {
  const { services } = ctx;
  const activeId = services.playback.activeCueOf(cuelistId);
  if (!activeId) return [];
  const compiled = services.program.ensureFresh();
  const list = s.program.cuelistWithCues(cuelistId);
  if (!compiled || !list || !list.cues.some((c) => c.id === activeId)) return [];
  const state = resolveCueState(list, activeId, compiled.ctx);
  return state ? state.effects.filter((e) => e.presetId === undefined).map((e) => e.effect) : [];
}

interface RecordCueInput {
  cuelistId: string;
  cueNumber?: string | undefined;
  recordMode?: 'blocked' | 'tracking' | undefined;
  recordAs: RecordAs;
  name?: string | undefined;
  clearProgrammer?: boolean | undefined;
  mode: 'merge' | 'replace' | 'insert';
}

function recordCue(
  ctx: ServerContext,
  input: RecordCueInput,
): { cue: CueRecord; created: boolean } {
  const { services } = ctx;
  const s = openProgramSession(ctx);
  const list = s.program.cuelist(input.cuelistId);
  if (!list) throw BeaconError.notFound('Cuelist not found', { cuelistId: input.cuelistId });
  const siblings = s.program.cues(list.id);

  let existing: CueRecord | undefined;
  let number: string;
  if (input.cueNumber !== undefined) {
    number = normalizeCueNumber(input.cueNumber);
    const h = cueNumberToHundredths(number);
    existing = siblings.find((c) => cueNumberToHundredths(c.number) === h);
    if (existing && input.mode === 'insert') {
      throw BeaconError.conflict(`Cue number ${number} is already used in this cuelist`, {
        number,
        cueId: existing.id,
      });
    }
  } else {
    let after: string | undefined;
    if (input.mode === 'insert') {
      const activeId = services.playback.activeCueOf(list.id);
      after = siblings.find((c) => c.id === activeId)?.number;
    }
    const suggested = suggestCueNumber(
      siblings.map((c) => c.number),
      after,
    );
    if (suggested === null) {
      throw BeaconError.conflict(
        'There is no free cue number at that position. Renumber the cuelist (cue.renumber) or give a number.',
      );
    }
    number = suggested;
  }

  const merging = existing !== undefined && input.mode === 'merge';
  const cueMode = merging
    ? (existing as CueRecord).mode
    : (input.recordMode ?? existing?.mode ?? 'blocked');
  const snapshot = !merging && cueMode === 'blocked';
  const base: FixtureValues = snapshot ? activeLook(ctx, s, list.id) : {};
  const baseEffects: EffectInstance[] = snapshot ? activeEffects(ctx, s, list.id) : [];
  const source = sourceOf(ctx, s, [...Object.keys(base), ...Object.keys(existing?.values ?? {})]);
  const programmed = input.recordAs === 'values' ? expandAll(source.values, source) : source.values;
  if (
    isEmptyValues(programmed) &&
    source.effects.length === 0 &&
    (merging || (isEmptyValues(base) && baseEffects.length === 0))
  ) {
    throw BeaconError.conflict('The programmer is empty: there is nothing to record');
  }

  const start: FixtureValues = merging ? (existing as CueRecord).values : base;
  const values = mergeFixtureValues(start, programmed, source.profileOf, source.lookup);
  const effects = mergeEffectsById(
    merging ? (existing as CueRecord).effects : baseEffects,
    source.effects,
  );
  assertValuesValid(s, values, existing?.values);

  let cue: CueRecord;
  if (existing) {
    cue = cueRecordSchema.parse({
      ...existing,
      mode: cueMode,
      values,
      effects,
      ...(input.name !== undefined ? { name: input.name } : {}),
    });
  } else {
    cue = cueRecordSchema.parse({
      id: newId<CueId>(),
      cuelistId: list.id,
      number,
      name: input.name ?? '',
      mode: cueMode,
      values,
      effects,
    });
  }
  const stored = s.atomic(() => s.putCue(cue, existing ?? null));
  ctx.recorder.summary = `Recorded ${cueLabel(stored)} in cuelist ${list.number} "${list.name}"`;
  afterRecord(ctx, input.clearProgrammer);
  return { cue: stored, created: !existing };
}

const ALL_FAMILIES: ReadonlySet<PresetFamily> = new Set(PRESET_FAMILIES);

/** Entries of `values` that belong to the families (colour intents are Color). */
function familyEntries(
  values: AttributeValues,
  families: ReadonlySet<PresetFamily>,
): AttributeValues {
  const out: AttributeValues = {};
  for (const key in values) {
    const value = values[key] as AttributeValue;
    if (inFamilies(key, value, families)) out[key] = value;
  }
  return out;
}

/** The programmer's values for a preset: references resolved, family filtered, per fixture. */
function presetValuesFromProgrammer(
  source: Source,
  families: ReadonlySet<PresetFamily>,
): Record<string, AttributeValues> {
  const byFixture: Record<string, AttributeValues> = {};
  for (const fixtureId of Object.keys(source.values)) {
    const expanded = expandPresetRefs(
      (source.values as Record<string, AttributeValues>)[fixtureId] as AttributeValues,
      fixtureId,
      source.profileOf(fixtureId),
      source.lookup,
    );
    const filtered = familyEntries(expanded, families);
    if (Object.keys(filtered).length > 0) byFixture[fixtureId] = filtered;
  }
  return byFixture;
}

/** The default families of a category (every family for one that no longer exists). */
function familiesOf(s: ProgramSession, categoryId: string): ReadonlySet<PresetFamily> {
  const category = s.program.presetCategory(categoryId);
  return category ? new Set(category.families) : ALL_FAMILIES;
}

/** Per profile, from the first recorded fixture of each profile (`global: true`). */
function globalize(
  byFixture: Record<string, AttributeValues>,
  profileOf: (fixtureId: string) => string | undefined,
): Record<string, AttributeValues> {
  const byProfile: Record<string, AttributeValues> = {};
  for (const [fixtureId, values] of Object.entries(byFixture)) {
    const profileId = profileOf(fixtureId);
    if (profileId !== undefined && !(profileId in byProfile)) byProfile[profileId] = values;
  }
  return byProfile;
}

/** Bind the recording commands (cues and presets from the programmer, blind commit). */
export function registerRecordHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(cueRecord, (input, ctx) => recordCue(ctx, input));

  registry.register(cueInsert, (input, ctx) => recordCue(ctx, { ...input, mode: 'insert' }));

  registry.register(cueUpdateFromProgrammer, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCue(s, input.cueId);
    if (input.cuelistId !== undefined && input.cuelistId !== current.cuelistId) {
      throw BeaconError.conflict('That cue is not in the given cuelist', {
        cueId: current.id,
        cuelistId: input.cuelistId,
      });
    }
    const source = sourceOf(ctx, s, Object.keys(current.values));
    const programmed =
      input.recordAs === 'values' ? expandAll(source.values, source) : source.values;
    requireNonEmpty(source, programmed, 'into the cue');
    const values = mergeFixtureValues(current.values, programmed, source.profileOf, source.lookup);
    assertValuesValid(s, values, current.values);
    const effects = mergeEffectsById(current.effects, source.effects);
    const next = s.atomic(() =>
      s.putCue(cueRecordSchema.parse({ ...current, values, effects }), current),
    );
    ctx.recorder.summary = `Updated ${cueLabel(next)} from the programmer`;
    afterRecord(ctx, input.clearProgrammer);
    return { cue: next };
  });

  registry.register(presetRecordFromProgrammer, (input, ctx) => {
    const s = openProgramSession(ctx);
    const source = sourceOf(ctx, s);
    const families = familiesOf(s, input.category);
    let byFixture: Record<string, AttributeValues> = presetValuesFromProgrammer(source, families);
    const withEffects = input.includeEffects ?? families.size === ALL_FAMILIES.size;
    if (Object.keys(byFixture).length === 0 && !(withEffects && source.effects.length > 0)) {
      throw BeaconError.conflict(
        `The Live layer has no ${[...families].join('/')} values to record`,
      );
    }
    let byProfile: Record<string, AttributeValues> = {};
    if (input.global) {
      byProfile = globalize(byFixture, source.profileOf);
      byFixture = {};
    }
    const result = savePreset(s, ctx, {
      category: input.category,
      scope: input.scope,
      number: input.number,
      name: input.name,
      merge: input.merge,
      byFixture: byFixture,
      byProfile: byProfile,
      ...(withEffects ? { effects: source.effects } : {}),
    });
    afterRecord(ctx, input.clearProgrammer);
    return result;
  });

  registry.register(presetRecordFromOutput, (input, ctx) => {
    const s = openProgramSession(ctx);
    const families = new Set(input.families ?? familiesOf(s, input.category));
    let fixtureIds: Set<string> | null = null;
    if (input.source === 'selected') {
      const chosen = input.fixtureIds ?? ctx.services.programmer.selection(ctx.actor);
      if (chosen.length === 0) {
        throw BeaconError.conflict('No fixtures selected. Select fixtures or choose all fixtures.');
      }
      fixtureIds = new Set(chosen);
    }
    let byFixture = readOutputValues(ctx.services, { fixtureIds, families });
    const source = sourceOf(ctx, s, Object.keys(byFixture));
    const effects = input.includeEffects ? source.effects : [];
    if (Object.keys(byFixture).length === 0 && effects.length === 0) {
      throw BeaconError.conflict(
        `Nothing to record: ${input.source === 'all' ? 'the fixtures have' : 'the selected fixtures have'} no ${[...families].join('/')} output`,
      );
    }
    let byProfile: Record<string, AttributeValues> = {};
    if (input.global) {
      byProfile = globalize(byFixture, source.profileOf);
      byFixture = {};
    }
    return savePreset(s, ctx, {
      category: input.category,
      scope: input.scope,
      number: input.number,
      name: input.name,
      merge: input.merge,
      byFixture,
      byProfile,
      ...(effects.length > 0 ? { effects } : {}),
    });
  });

  registry.register(programmerCommitBlind, (input, ctx) => {
    const { services } = ctx;
    const target = services.programmer.target(ctx.actor);
    if (!target) {
      throw BeaconError.conflict('No blind target is set. Use programmer.setTarget first.');
    }
    const s = openProgramSession(ctx);

    if (target.kind === 'cue') {
      const current = requireCue(s, target.cueId);
      const source = sourceOf(ctx, s, Object.keys(current.values));
      requireNonEmpty(source, source.values, 'into the cue');
      const values = mergeFixtureValues(
        current.values,
        source.values,
        source.profileOf,
        source.lookup,
      );
      assertValuesValid(s, values, current.values);
      const effects = mergeEffectsById(current.effects, source.effects);
      const next = s.atomic(() =>
        s.putCue(cueRecordSchema.parse({ ...current, values, effects }), current),
      );
      ctx.recorder.summary = `Committed blind edits to ${cueLabel(next)}`;
      afterRecord(ctx, input.clearProgrammer);
      return { target: { kind: 'cue' as const, cue: next } };
    }

    const current = s.program.preset(target.presetId);
    if (!current) throw BeaconError.notFound('Preset not found', { presetId: target.presetId });
    const source = sourceOf(ctx, s);
    const families = familiesOf(s, current.category);
    const incoming = presetValuesFromProgrammer(source, families);
    const withEffects = families.size === ALL_FAMILIES.size && source.effects.length > 0;
    if (Object.keys(incoming).length === 0 && !withEffects) {
      throw BeaconError.conflict(
        `The programmer has no ${[...families].join('/')} values to commit`,
      );
    }
    assertFixturesExist(s, Object.keys(incoming));
    const next = presetSchema.parse({
      ...current,
      values: {
        byFixture: mergeKeyedValues(current.values.byFixture, incoming),
        byProfile: current.values.byProfile,
      },
      ...(withEffects ? { effects: mergeEffectsById(current.effects ?? [], source.effects) } : {}),
    });
    s.atomic(() => writerFor(s, current.scope).put('presets', next, current));
    ctx.recorder.summary = `Committed blind edits to ${current.category} preset ${current.number} "${current.name}"`;
    afterRecord(ctx, input.clearProgrammer);
    return { target: { kind: 'preset' as const, preset: next } };
  });
}
