import {
  BeaconError,
  cueNumberToHundredths,
  cueRecord,
  cueRecordSchema,
  expandPresetEffects,
  lookToValues,
  newId,
  normalizeCueNumber,
  PRESET_FAMILIES,
  presetRecordFromOutput,
  presetRefFixtures,
  presetRefsOf,
  resolveCueState,
  resolveGroupFixtures,
  suggestCueNumber,
} from '@beacon/core';
import type {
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
  isEmptyValues,
  mergeEffectsById,
  mergeFixtureValues,
} from '../playback/values.js';
import { UnlinkTally, inheritedValues, unlinkForEdit } from '../playback/unlink.js';
import { readCueValues, readOutputValues } from '../playback/output-values.js';
import type { ServerContext } from '../services.js';
import { savePreset } from './handlers-program.js';
import { assertValuesValid, openProgramSession } from './program-support.js';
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

/**
 * Clear the recording actor's buffer (the AI assistant's own blind workspace, never the user's
 * Live) unless `clearProgrammer: false` keeps it for another recording.
 */
function afterRecord(ctx: ServerContext, clear: boolean | undefined): void {
  const { services } = ctx;
  if (clear === false) return;
  // The recompile of the new cue is about to be scheduled by `show.changes`; tell the service
  // now so the programmer output waits for it instead of flashing back to the old look.
  services.program.invalidate();
  services.programmer.clearAfterRecord(ctx.actor);
}

const cueLabel = (c: Pick<CueRecord, 'number' | 'name'>): string =>
  c.name ? `cue ${c.number} "${c.name}"` : `cue ${c.number}`;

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
    throw BeaconError.conflict('Nothing is set yet: there is nothing to record');
  }

  const start: FixtureValues = merging ? (existing as CueRecord).values : base;
  // Like an edit by hand, recorded values unlink fixtures from the presets that gave them.
  const presets = { preset: source.lookup, profileOf: source.profileOf };
  const place = { id: existing?.id ?? newId<CueId>(), number, mode: cueMode, values: start };
  const compiled = services.program.ensureFresh();
  const unlinked =
    compiled && (merging || cueMode === 'tracking')
      ? unlinkForEdit({
          values: start,
          effects: merging ? (existing as CueRecord).effects : baseEffects,
          inherited: inheritedValues(
            {
              ...list,
              cues: [...siblings.filter((c) => c.id !== place.id), place as CueRecord].sort(
                (a, b) => cueNumberToHundredths(a.number) - cueNumberToHundredths(b.number),
              ),
            },
            place.id,
            presets,
          ),
          incoming: programmed,
          mode: services.system.settings.get('presets.unlink'),
          source: presets,
          colorModel: (id) => compiled.ctx.index.colorModel(id),
          tally: new UnlinkTally(),
        })
      : { values: start, effects: merging ? (existing as CueRecord).effects : baseEffects };
  const values = mergeFixtureValues(unlinked.values, programmed, source.profileOf, source.lookup);
  const effects = mergeEffectsById(unlinked.effects, source.effects);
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

/**
 * The effects of the caller's Live layer: its own effects and those of the FX presets its
 * values reference (as they run, aimed at their fixtures).
 */
function liveEffects(ctx: ServerContext, s: ProgramSession): EffectInstance[] {
  const values = ctx.services.programmer.values(ctx.actor) as FixtureValues;
  const own = structuredClone([...ctx.services.programmer.effects(ctx.actor)]);
  const presets = new Map(s.program.presets().map((p) => [p.id as string, p]));
  const fromPresets = expandPresetEffects(
    presetRefsOf(values),
    { presets },
    presetRefFixtures(values),
  ).map((p) => structuredClone(p.effect));
  const ids = new Set(own.map((fx) => fx.id as string));
  return [...fromPresets.filter((fx) => !ids.has(fx.id)), ...own];
}

/**
 * The effects an FX preset records: those that run on at least one of `fixtureIds` (all of
 * them with `null`), without their targets, so the preset's effects run on whichever fixtures
 * it is applied to, as a color preset's color does. A preset effect's id (`preset:effect`) is
 * reduced to the effect's own id.
 */
function presetEffectsFor(
  s: ProgramSession,
  effects: readonly EffectInstance[],
  fixtureIds: ReadonlySet<string> | null,
): EffectInstance[] {
  const groups = s.program.groups();
  const out: EffectInstance[] = [];
  const seen = new Set<string>();
  for (const fx of effects) {
    if (fixtureIds !== null) {
      const targeted = new Set<string>(fx.targets.fixtureIds ?? []);
      if (fx.targets.groupId) {
        for (const id of resolveGroupFixtures(fx.targets.groupId, groups)) targeted.add(id);
      }
      if (![...targeted].some((id) => fixtureIds.has(id))) continue;
    }
    const id = (fx.id.split(':').pop() ?? fx.id) as EffectInstance['id'];
    if (seen.has(id)) continue;
    seen.add(id);
    const { unlinkedFrom: _from, ...copy } = structuredClone(fx);
    out.push({ ...copy, id, targets: {} });
  }
  return out;
}

/** Bind the recording commands (a cue from the programmer buffer, a preset from current values). */
export function registerRecordHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(cueRecord, (input, ctx) => recordCue(ctx, input));

  registry.register(presetRecordFromOutput, async (input, ctx) => {
    const chooser = openProgramSession(ctx);
    const families = new Set(input.families ?? familiesOf(chooser, input.category));
    let fixtureIds: Set<string> | null = null;
    if (input.source === 'selected') {
      const chosen = input.fixtureIds ?? ctx.services.programmer.selection(ctx.actor);
      if (chosen.length === 0) {
        throw BeaconError.conflict('No fixtures selected. Select fixtures or choose all fixtures.');
      }
      fixtureIds = new Set(chosen);
    }
    const read = { fixtureIds, families };
    const cue = input.cueId === undefined ? null : readCueValues(ctx.services, input.cueId, read);
    // The effects that go with the values: the cue's, or the caller's Live ones, for the
    // recorded fixtures. The Effects family (an FX preset category) asks for them too.
    const effects =
      input.includeEffects || families.has('Effects')
        ? presetEffectsFor(chooser, cue?.effects ?? liveEffects(ctx, chooser), fixtureIds)
        : [];
    let byFixture = cue ? cue.byFixture : await readOutputValues(ctx.services, read);
    if (Object.keys(byFixture).length === 0 && effects.length === 0) {
      const who = input.source === 'all' ? 'the fixtures have' : 'the selected fixtures have';
      const kinds = [...families].map((f) => (f === 'Effects' ? 'effects' : f)).join('/');
      throw BeaconError.conflict(
        cue
          ? `Nothing to record: ${who} no ${kinds} values in ${cue.label}`
          : `Nothing to record: ${who} no ${kinds} output`,
      );
    }
    // Opened after the engine answered, so it sees the show as it is now.
    const s = openProgramSession(ctx);
    const source = sourceOf(ctx, s, Object.keys(byFixture));
    let byProfile: Record<string, AttributeValues> = {};
    if (input.global) {
      byProfile = globalize(byFixture, source.profileOf);
      byFixture = {};
    }
    const saved = savePreset(s, ctx, {
      category: input.category,
      scope: input.scope,
      number: input.number,
      name: input.name,
      merge: input.merge,
      byFixture,
      byProfile,
      ...(effects.length > 0 ? { effects } : {}),
    });
    ctx.recorder.summary = `${ctx.recorder.summary ?? 'Recorded a preset'} from ${cue ? cue.label : 'Live'}`;
    return saved;
  });
}
