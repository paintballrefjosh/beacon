import {
  BeaconError,
  cueCreate,
  cueDelete,
  cueMove,
  cuePaste,
  cuePasteValues,
  cueRecordSchema,
  cueRemoveEffect,
  cueSetEffect,
  expandPresetEffects,
  presetRefFixtures,
  presetRefsOf,
  resolveCuelistEffects,
  cueRenumber,
  cueSetMode,
  cueSetTiming,
  cueSetValues,
  cueTimingSchema,
  cueUpdate,
  cuelistCreate,
  cuelistDelete,
  cuelistDuplicate,
  cuelistRecordSchema,
  cuelistUpdate,
  cueNumberToHundredths,
  lowestFreeNumber,
  newId,
  normalizeCueNumber,
  parseAttributeKey,
  patchFixtureValues,
  sequenceCueNumbers,
  startedPresets,
  suggestCueNumber,
  validateCueTimecode,
  yieldToPreset,
} from '@beacon/core';
import type {
  AttributeValues,
  CommandRegistry,
  CueId,
  CueLink,
  CueRecord,
  CueTiming,
  CueTrigger,
  CueTimingPatch,
  CuelistId,
  CuelistRecord,
  EffectInstance,
  FixtureId,
  PresetSource,
  PresetUnlinked,
} from '@beacon/core';
import type { z } from 'zod';
import { deepEqual } from '../undo/doc-json.js';
import { assertNoOverlap, editEffect, targetFixtures } from '../playback/effect-edit.js';
import {
  UnlinkTally,
  alreadyOwn,
  inheritedValues,
  lookOf,
  unlinkForEdit,
} from '../playback/unlink.js';
import { mergeEffectsById, mergeOver } from '../playback/values.js';
import type { CompiledShow } from '../playback/program-service.js';
import type { ServerContext } from '../services.js';
import {
  assertFixturesExist,
  assertValuesValid,
  openProgramSession,
  plural,
} from './program-support.js';
import type { ProgramSession } from './program-support.js';
import { listSome } from './rig-support.js';

const cuelistLabel = (l: Pick<CuelistRecord, 'number' | 'name'>): string =>
  `cuelist ${l.number} "${l.name}"`;
const cueLabel = (c: Pick<CueRecord, 'number' | 'name'>): string =>
  c.name ? `cue ${c.number} "${c.name}"` : `cue ${c.number}`;

function requireCuelist(s: ProgramSession, id: string): CuelistRecord {
  const list = s.program.cuelist(id);
  if (!list) throw BeaconError.notFound('Cuelist not found', { cuelistId: id });
  return list;
}

function requireCue(s: ProgramSession, id: string): CueRecord {
  const cue = s.program.cue(id);
  if (!cue) throw BeaconError.notFound('Cue not found', { cueId: id });
  return cue;
}

function assertCuelistNumberFree(s: ProgramSession, number: number, exceptId?: string): void {
  const other = s.program.cuelistByNumber(number);
  if (other && other.id !== exceptId) {
    throw BeaconError.conflict(`Cuelist number ${number} is used by "${other.name}"`, {
      number,
      cuelistId: other.id,
    });
  }
}

/** A cue number must be unique in its cuelist ("1.5" and "1.50" are the same number). */
function assertCueNumberFree(
  siblings: readonly CueRecord[],
  number: string,
  exceptCueId?: string,
): void {
  const h = cueNumberToHundredths(number);
  const other = siblings.find((c) => c.id !== exceptCueId && cueNumberToHundredths(c.number) === h);
  if (other) {
    throw BeaconError.conflict(`Cue number ${number} is already used in this cuelist`, {
      number,
      cueId: other.id,
    });
  }
}

/** A link must point at a cue of the same cuelist. */
function assertLinkValid(s: ProgramSession, cuelistId: string, link: CueLink): void {
  const target = s.program.cue(link.cueId);
  if (!target) throw BeaconError.notFound('The linked cue does not exist', { cueId: link.cueId });
  if (target.cuelistId !== cuelistId) {
    throw BeaconError.validation('A cue can only link to a cue of the same cuelist', [
      { path: ['link', 'cueId'], message: 'the linked cue is in another cuelist' },
    ]);
  }
}

/** The timing with the given fields changed. */
export function applyTimingPatch(current: CueTiming, patch: CueTimingPatch): CueTiming {
  const draft: Record<string, unknown> = { ...current };
  if (patch.fadeSec !== undefined) draft['fadeSec'] = patch.fadeSec;
  if (patch.curve === null) delete draft['curve'];
  else if (patch.curve !== undefined) draft['curve'] = patch.curve;
  return cueTimingSchema.parse(draft);
}

/**
 * A timecode trigger's frame must be a valid timecode for the cuelist's rate (when the cuelist
 * fixes one; otherwise any rate is possible and only the syntax is checked).
 */
function assertTriggerValid(list: CuelistRecord, trigger: CueTrigger): void {
  if (trigger.kind !== 'timecode') return;
  const problem = validateCueTimecode(trigger.frame, list.timecode?.rate);
  if (problem) {
    throw BeaconError.validation(`Invalid timecode trigger "${trigger.frame}": ${problem}`, [
      { path: ['trigger', 'frame'], message: problem },
    ]);
  }
}

/** What `createCueIn` needs: `cue.create` without the cuelist. */
type CreateCueInput = Omit<z.input<typeof cueCreate.input>, 'cuelistId'>;

/**
 * Add a cue to a cuelist: the number is the given one, or the free number at the requested
 * position (after a cue, at the start, or after the last cue). Must run inside `s.atomic`.
 */
function createCueIn(s: ProgramSession, list: CuelistRecord, raw: CreateCueInput): CueRecord {
  const input = cueCreate.input.parse({ ...raw, cuelistId: list.id });
  const siblings = s.program.cues(list.id);

  let number: string;
  if (input.number !== undefined) {
    number = normalizeCueNumber(input.number);
    assertCueNumberFree(siblings, number);
  } else {
    let after: string | null | undefined;
    if (input.afterCueId !== undefined) {
      const anchor = siblings.find((c) => c.id === input.afterCueId);
      if (!anchor) {
        throw BeaconError.notFound('afterCueId is not a cue of this cuelist', {
          cueId: input.afterCueId,
        });
      }
      after = anchor.number;
    } else if (input.atStart) {
      after = null;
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

  assertValuesValid(s, input.values);
  assertTriggerValid(list, input.trigger);
  const id = newId<CueId>();
  if (input.link) assertLinkValid(s, list.id, input.link);
  const cue = cueRecordSchema.parse({
    id,
    cuelistId: list.id,
    number,
    name: input.name,
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
    mode: input.mode,
    values: input.values,
    effects: input.effects,
    ...(input.stopEffects !== undefined ? { stopEffects: input.stopEffects } : {}),
    timing: cueTimingSchema.parse(input.timing ?? {}),
    trigger: input.trigger,
    ...(input.link ? { link: input.link } : {}),
    markEnabled: input.markEnabled,
    ...(input.restartEffects ? { restartEffects: true } : {}),
    ...(input.macros?.length ? { macros: input.macros } : {}),
    ...(input.externalRef ? { externalRef: input.externalRef } : {}),
  });
  return s.putCue(cue, null);
}

/** `cue.update` as a function (`cue.paste` runs several in one step). Run inside `s.atomic`. */
function updateCueIn(s: ProgramSession, input: z.output<typeof cueUpdate.input>): CueRecord {
  const current = requireCue(s, input.cueId);
  const draft: Record<string, unknown> = { ...current };

  if (input.number !== undefined) {
    const number = normalizeCueNumber(input.number);
    if (number !== current.number) {
      assertCueNumberFree(s.program.cues(current.cuelistId), number, current.id);
    }
    draft['number'] = number;
  }
  if (input.name !== undefined) draft['name'] = input.name;
  if (input.notes === null) delete draft['notes'];
  else if (input.notes !== undefined) draft['notes'] = input.notes;
  if (input.mode !== undefined) draft['mode'] = input.mode;
  if (input.values !== undefined) {
    assertValuesValid(s, input.values, current.values);
    draft['values'] = input.values;
  }
  if (input.valuesPatch !== undefined) {
    const values = patchFixtureValues(current.values, input.valuesPatch);
    assertValuesValid(s, values, current.values);
    draft['values'] = values;
  }
  if (input.effects !== undefined) draft['effects'] = input.effects;
  if (input.effectsPatch !== undefined) {
    const removed = new Set<string>(input.effectsPatch.remove);
    draft['effects'] = current.effects.filter((effect) => !removed.has(effect.id));
  }
  if (input.stopEffects === null) delete draft['stopEffects'];
  else if (input.stopEffects !== undefined) draft['stopEffects'] = input.stopEffects;
  if (input.stopEffectsPatch !== undefined) {
    const stops = new Set(current.stopEffects ?? []);
    for (const id of input.stopEffectsPatch.remove ?? []) stops.delete(id);
    for (const id of input.stopEffectsPatch.add ?? []) stops.add(id);
    if (stops.size > 0) draft['stopEffects'] = [...stops];
    else delete draft['stopEffects'];
  }
  if (input.timing !== undefined) draft['timing'] = applyTimingPatch(current.timing, input.timing);
  if (input.trigger !== undefined) {
    assertTriggerValid(requireCuelist(s, current.cuelistId), input.trigger);
    draft['trigger'] = input.trigger;
  }
  if (input.link === null) delete draft['link'];
  else if (input.link !== undefined) {
    assertLinkValid(s, current.cuelistId, input.link);
    draft['link'] = input.link;
  }
  if (input.markEnabled !== undefined) draft['markEnabled'] = input.markEnabled;
  if (input.restartEffects === true) draft['restartEffects'] = true;
  else if (input.restartEffects === false) delete draft['restartEffects'];
  if (input.macros?.length) draft['macros'] = input.macros;
  else if (input.macros) delete draft['macros'];
  if (input.externalRef === null) delete draft['externalRef'];
  else if (input.externalRef !== undefined) draft['externalRef'] = input.externalRef;

  return s.putCue(cueRecordSchema.parse(draft), current);
}

/** An undo burst for edits to the same attributes of the same fixtures in one cue. */
const CUE_EDIT_COALESCE_MS = 1000;

/** Remove the keys `release` names (`Name`, `Name.N`, `Color`) from one fixture's values. */
function releaseKeys(values: AttributeValues, release: readonly string[]): AttributeValues {
  const out: AttributeValues = { ...values };
  const names = new Set(release);
  for (const key of Object.keys(out)) {
    if (names.has(key) || names.has(parseAttributeKey(key).attribute)) delete out[key];
  }
  return out;
}

/**
 * A cue's values and effects once `incoming` (accepted values per fixture) is laid over them:
 * fixtures whose values change are unlinked from the presets that gave them (SPEC §4.6), and a
 * preset applied here takes over from copies of its effects.
 */
function editCueContent(
  ctx: ServerContext,
  s: ProgramSession,
  compiled: CompiledShow,
  current: CueRecord,
  base: Readonly<Record<string, AttributeValues>>,
  incoming: Readonly<Record<string, AttributeValues>>,
  tally: UnlinkTally,
): { values: Record<string, AttributeValues>; effects: EffectInstance[] } {
  const lookup = (id: string) => s.program.preset(id);
  const source: PresetSource = {
    preset: lookup,
    profileOf: (id) => compiled.ctx.fixtures.get(id)?.profileId,
  };
  const colorModel = (id: string) => compiled.ctx.index.colorModel(id);
  let values: Record<string, AttributeValues> = { ...base };
  let effects = current.effects;
  if (Object.entries(incoming).some(([id, own]) => !alreadyOwn(base[id], own))) {
    const list = s.program.cuelistWithCues(current.cuelistId);
    ({ values, effects } = unlinkForEdit({
      values,
      effects,
      inherited: list ? inheritedValues(list, current.id, source) : {},
      incoming,
      mode: ctx.services.system.settings.get('presets.unlink'),
      source,
      colorModel,
      tally,
    }));
  }
  for (const [id, own] of Object.entries(incoming)) {
    const next = mergeOver(values[id] ?? {}, own, id, source.profileOf(id), lookup, colorModel(id));
    if (Object.keys(next).length > 0) values[id] = next;
    else delete values[id];
  }
  for (const [presetId, on] of startedPresets(incoming)) {
    effects = yieldToPreset(effects, presetId, on);
  }
  return { values, effects };
}

/** `cue.setValues` (see its description): edit some fixtures' values inside one cue. */
function setCueValues(
  ctx: ServerContext,
  input: z.output<typeof cueSetValues.input>,
): z.output<typeof cueSetValues.output> {
  const s = openProgramSession(ctx);
  const current = requireCue(s, input.cueId);
  const fixtureIds = [...new Set(input.fixtureIds)];
  assertFixturesExist(s, fixtureIds);
  const set = input.set ?? {};
  assertValuesValid(s, Object.fromEntries(fixtureIds.map((id) => [id, set])));
  // The slot layout (which fixture has which attribute) does not depend on cue data, so the
  // last compile is good enough: a fader drag must not force a recompile per message.
  let compiled = ctx.services.program.current();
  if (!compiled?.showId || fixtureIds.some((id) => !compiled?.ctx.fixtures.has(id))) {
    compiled = ctx.services.program.ensureFresh();
  }
  if (!compiled?.showId) throw BeaconError.conflict('No show is open. Open a show first.');
  const { programmer } = ctx.services;
  const release = input.release ?? [];

  const base: Record<string, AttributeValues> = {};
  for (const [id, own] of Object.entries(current.values)) base[id] = { ...own };
  const incoming: Record<string, AttributeValues> = {};
  const applied: FixtureId[] = [];
  const skipped: FixtureId[] = [];
  for (const fixtureId of fixtureIds) {
    const accepted: AttributeValues = {};
    for (const [key, value] of Object.entries(set)) {
      if (programmer.hasAttribute(compiled, fixtureId, key, value)) accepted[key] = value;
    }
    const before = base[fixtureId] ?? {};
    const released = release.length > 0 ? releaseKeys(before, release) : before;
    const releasedSome = Object.keys(released).length !== Object.keys(before).length;
    if (Object.keys(accepted).length === 0 && !releasedSome) {
      skipped.push(fixtureId);
      continue;
    }
    if (Object.keys(released).length > 0) base[fixtureId] = released;
    else delete base[fixtureId];
    incoming[fixtureId] = accepted;
    applied.push(fixtureId);
  }
  if (applied.length === 0 && release.length === 0) {
    throw BeaconError.conflict('None of the fixtures has the attribute being set', {
      fixtureIds: skipped,
    });
  }

  // A blocked cue is the whole look and a tracking cue only the changes: either way the entries
  // not touched here stay exactly as they were.
  const tally = new UnlinkTally();
  const { values, effects } = editCueContent(ctx, s, compiled, current, base, incoming, tally);
  const stored =
    deepEqual(values, current.values) && deepEqual(effects, current.effects)
      ? current
      : s.atomic(() => s.putCue(cueRecordSchema.parse({ ...current, values, effects }), current));
  const keys = [...Object.keys(set), ...release.map((k) => `-${k}`)].sort();
  ctx.recorder.summary = `Edited ${cueLabel(stored)} (${keys.join(', ')})`;
  ctx.recorder.coalesce = {
    key: `cue.setValues:${current.id}:${keys.join(',')}:${[...applied].sort().join(',')}`,
    windowMs: CUE_EDIT_COALESCE_MS,
  };
  return { cue: stored, applied, skipped, ...tally.output((id) => s.program.preset(id)) };
}

/** `cue.setEffect` and `cue.removeEffect` (see their descriptions). */
function editCueEffect(
  ctx: ServerContext,
  cueId: string,
  effectId: string,
  next: EffectInstance | null,
  fixtureIds: readonly string[] | undefined,
): { cue: CueRecord; effect: EffectInstance | null; unlinked?: PresetUnlinked[] } {
  const s = openProgramSession(ctx);
  const current = requireCue(s, cueId);
  const compiled = ctx.services.program.ensureFresh();
  const list = s.program.cuelistWithCues(current.cuelistId);
  if (!compiled?.showId || !list) {
    throw BeaconError.conflict('No show is open. Open a show first.');
  }
  const lookup = (id: string) => s.program.preset(id);
  const source: PresetSource = {
    preset: lookup,
    profileOf: (id) => compiled.ctx.fixtures.get(id)?.profileId,
  };
  const at = list.cues.findIndex((cue) => cue.id === current.id);
  const playing = resolveCuelistEffects({ ...list, cues: list.cues.slice(0, at + 1) });
  const inherited = inheritedValues(list, current.id, source);
  const tracked = current.mode === 'tracking' ? (playing[at - 1] ?? []) : [];
  const tally = new UnlinkTally();
  const result = editEffect(
    {
      values: current.values,
      effects: current.effects,
      playing: playing[at] ?? [],
      tracked: new Set(tracked.map((fx) => fx.id as string)),
      inherited,
    },
    effectId,
    next,
    fixtureIds,
    {
      mode: ctx.services.system.settings.get('presets.unlink'),
      source,
      colorModel: (id) => compiled.ctx.index.colorModel(id),
      fixturesOf: (targets) => targetFixtures(targets, compiled),
      tally,
    },
  );
  const values = result?.values ?? current.values;
  let effects = result?.effects ?? current.effects;
  if (!result) {
    if (!next || fixtureIds) throw BeaconError.notFound('Effect not found', { effectId });
    // A new effect: it needs fixtures, and must not fight with what already plays.
    const ids = targetFixtures(next.targets, compiled);
    if (ids.length === 0) {
      throw BeaconError.conflict('The effect has no targets. Give the fixtures it plays on.');
    }
    const unknown = ids.find((id) => !compiled.ctx.fixtures.has(id));
    if (unknown) throw BeaconError.notFound('Fixture not found', { fixtureId: unknown });
    const look: Record<string, AttributeValues> = {};
    for (const id of new Set([...Object.keys(inherited), ...Object.keys(current.values)])) {
      look[id] = lookOf(current.values, inherited, id, source);
    }
    const fromPresets = expandPresetEffects(
      presetRefsOf(look),
      compiled.ctx,
      presetRefFixtures(look),
    ).map((p) => p.effect);
    assertNoOverlap(compiled, [next], [...(playing[at] ?? []), ...fromPresets]);
    effects = [...current.effects, next];
  }
  const stop = [...new Set([...(current.stopEffects ?? []), ...(result?.stop ?? [])])];
  const cue = s.atomic(() =>
    s.putCue(
      cueRecordSchema.parse({
        ...current,
        values,
        effects,
        ...(stop.length > 0 ? { stopEffects: stop } : {}),
      }),
      current,
    ),
  );
  if (result && next) {
    // Settings moved in the editor arrive one after the other: one undo step.
    ctx.recorder.coalesce = {
      key: `cue.setEffect:${current.id}:${result.stored?.id ?? effectId}`,
      windowMs: CUE_EDIT_COALESCE_MS,
    };
  }
  // As stored: a limit may have changed its size.
  const id = (result ? result.stored : next)?.id;
  const effect = cue.effects.find((fx) => fx.id === id) ?? null;
  return { cue, effect, ...tally.output(lookup) };
}

/** Bind the cuelist and cue data commands (no playback, no programmer recording). */
export function registerCueHandlers(registry: CommandRegistry<ServerContext>): void {
  // ---- cuelists ----------------------------------------------------------------------------

  registry.register(cuelistCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const number = input.number ?? lowestFreeNumber(s.program.cuelists().map((l) => l.number));
    assertCuelistNumberFree(s, number);
    const list = cuelistRecordSchema.parse({
      id: newId<CuelistId>(),
      number,
      name: input.name,
      priority: input.priority,
      intensityMerge: input.intensityMerge,
      unrecordedFixtures: input.unrecordedFixtures,
      releaseTimeSec: input.releaseTimeSec,
      wrap: input.wrap,
      backFromFirst: input.backFromFirst,
      masterLevel: input.masterLevel,
      autoPlay: input.autoPlay,
      macrosOnDirect: input.macrosOnDirect,
      effectSync: input.effectSync,
    });
    s.atomic(() => s.showWriter.put('cuelists', list, null));
    ctx.recorder.summary = `Created ${cuelistLabel(list)}`;
    return list;
  });

  registry.register(cuelistUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCuelist(s, input.cuelistId);
    if (input.number !== undefined) assertCuelistNumberFree(s, input.number, current.id);
    const { cuelistId: _id, timecode, ...changes } = input;
    const draft: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(changes)) if (value !== undefined) draft[key] = value;
    if (timecode === null) delete draft['timecode'];
    else if (timecode !== undefined) draft['timecode'] = timecode;
    const next = cuelistRecordSchema.parse(draft);
    s.atomic(() => s.showWriter.put('cuelists', next, current));
    ctx.recorder.summary = `Updated ${cuelistLabel(next)}`;
    return next;
  });

  registry.register(cuelistDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const list = requireCuelist(s, input.cuelistId);
    const cues = s.program.cues(list.id);
    s.atomic(() => {
      // Cues first: they reference the cuelist, and undo restores the cuelist before its cues.
      s.showWriter.remove(
        'cues',
        cues.map((cue) => ({ id: cue.id, before: cue })),
      );
      s.showWriter.remove('cuelists', [{ id: list.id, before: list }]);
    });
    ctx.recorder.summary = `Deleted ${cuelistLabel(list)} with ${plural(cues.length, 'cue')}`;
    return { cuelistId: list.id, deleted: true as const, deletedCues: cues.length };
  });

  registry.register(cuelistDuplicate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const source = requireCuelist(s, input.cuelistId);
    const number = input.number ?? lowestFreeNumber(s.program.cuelists().map((l) => l.number));
    assertCuelistNumberFree(s, number);
    const copy = cuelistRecordSchema.parse({
      ...source,
      id: newId<CuelistId>(),
      number,
      name: input.name ?? `${source.name} copy`.slice(0, 200),
    });
    const sourceCues = s.program.cues(source.id);
    const idMap = new Map<string, CueId>(sourceCues.map((c) => [c.id, newId<CueId>()]));
    const cues = sourceCues.map((cue) =>
      cueRecordSchema.parse({
        ...cue,
        id: idMap.get(cue.id),
        cuelistId: copy.id,
        ...(cue.link
          ? { link: { ...cue.link, cueId: idMap.get(cue.link.cueId) ?? cue.link.cueId } }
          : {}),
      }),
    );
    s.atomic(() => {
      s.showWriter.put('cuelists', copy, null);
      s.showWriter.putMany(
        'cues',
        cues.map((after) => ({ after, before: null })),
      );
    });
    ctx.recorder.summary = `Duplicated ${cuelistLabel(source)} as ${cuelistLabel(copy)}`;
    return { ...copy, cues };
  });

  // ---- cues --------------------------------------------------------------------------------

  registry.register(cueCreate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const list = requireCuelist(s, input.cuelistId);
    const stored = s.atomic(() => createCueIn(s, list, input));
    ctx.recorder.summary = `Created ${cueLabel(stored)} in ${cuelistLabel(list)}`;
    return stored;
  });

  registry.register(cueUpdate, (input, ctx) => {
    const s = openProgramSession(ctx);
    const next = s.atomic(() => updateCueIn(s, input));
    ctx.recorder.summary = `Updated ${cueLabel(next)}`;
    return next;
  });

  registry.register(cueSetValues, (input, ctx) => setCueValues(ctx, input));

  registry.register(cueSetEffect, (input, ctx) => {
    const next: EffectInstance = input.effect;
    const id = input.replaces ?? next.id;
    const out = editCueEffect(ctx, input.cueId, id, next, input.fixtureIds);
    ctx.recorder.summary = `Edited effect "${next.name}" in ${cueLabel(out.cue)}`;
    return { ...out, effect: out.effect ?? next };
  });

  registry.register(cueRemoveEffect, (input, ctx) => {
    const { effect: _removed, ...out } = editCueEffect(
      ctx,
      input.cueId,
      input.effectId,
      null,
      input.fixtureIds,
    );
    ctx.recorder.summary = `Removed an effect from ${cueLabel(out.cue)}`;
    return out;
  });

  registry.register(cuePasteValues, (input, ctx) => {
    const s = openProgramSession(ctx);
    const ids = [...new Set(input.cueIds)];
    const currents = ids.map((id) => requireCue(s, id));
    let compiled = ctx.services.program.current();
    if (!compiled?.showId) compiled = ctx.services.program.ensureFresh();
    if (!compiled?.showId) throw BeaconError.conflict('No show is open. Open a show first.');
    const { programmer } = ctx.services;
    const { accepted, count, skipped } = programmer.acceptable(compiled, input.values);
    const effects = input.effects ?? [];
    if (count === 0 && effects.length === 0) {
      throw BeaconError.conflict('None of the fixtures has the attributes being pasted', {
        fixtureIds: skipped.slice(0, 20),
      });
    }
    assertValuesValid(s, accepted);
    const tally = new UnlinkTally();
    const cues = s.atomic(() =>
      currents.map((current) => {
        const edited = editCueContent(
          ctx,
          s,
          compiled,
          // Read again: the cue may track from one that was just pasted into.
          requireCue(s, current.id),
          current.values,
          accepted,
          tally,
        );
        const merged = mergeEffectsById(edited.effects, effects);
        return s.putCue(
          cueRecordSchema.parse({ ...current, values: edited.values, effects: merged }),
          current,
        );
      }),
    );
    ctx.recorder.summary = `Pasted values into ${plural(cues.length, 'cue')}`;
    return {
      cues,
      applied: count * cues.length,
      skipped: skipped as FixtureId[],
      ...tally.output((id) => s.program.preset(id)),
    };
  });

  registry.register(cuePaste, (input, ctx) => {
    const s = openProgramSession(ctx);
    const list = requireCuelist(s, input.cuelistId);
    const { created, updated } = s.atomic(() => {
      const updated = input.update.map((change) => {
        if (requireCue(s, change.cueId).cuelistId !== list.id) {
          throw BeaconError.validation('A cue to change is not in this cuelist', [
            { path: ['update'], message: `cue ${change.cueId} is in another cuelist` },
          ]);
        }
        return updateCueIn(s, change);
      });
      const created: CueRecord[] = [];
      let after: string | undefined = input.afterCueId;
      for (const [index, cue] of input.insert.entries()) {
        const placement =
          after !== undefined
            ? { afterCueId: after }
            : index === 0 && input.atStart === true
              ? { atStart: true }
              : {};
        const stored = createCueIn(s, list, { ...cue, ...placement });
        created.push(stored);
        after = stored.id;
      }
      return { created, updated };
    });
    const parts = [
      created.length > 0 ? `added ${plural(created.length, 'cue')}` : null,
      updated.length > 0 ? `changed ${plural(updated.length, 'cue')}` : null,
    ].filter((part) => part !== null);
    ctx.recorder.summary = `Pasted: ${parts.join(' and ')} in ${cuelistLabel(list)}`;
    return { created, updated };
  });

  registry.register(cueDelete, (input, ctx) => {
    const s = openProgramSession(ctx);
    const ids = [...new Set(input.cueIds)];
    const found = ids.map((id) => s.program.cue(id));
    const missing = ids.filter((_, i) => !found[i]);
    if (missing.length > 0) {
      throw BeaconError.notFound(
        `Unknown cue${missing.length === 1 ? '' : 's'}: ${listSome(missing)}`,
        {
          ids: missing,
        },
      );
    }
    const doomed = found as CueRecord[];
    const doomedIds = new Set(ids);
    const lists = [...new Set(doomed.map((c) => c.cuelistId))];
    // Links that pointed at a deleted cue would dangle: clear them.
    const relinked = lists
      .flatMap((id) => s.program.cues(id))
      .filter((c) => !doomedIds.has(c.id) && c.link && doomedIds.has(c.link.cueId))
      .map((cue) => {
        const { link: _link, ...rest } = cue;
        return { after: rest, before: cue };
      });
    s.atomic(() => {
      s.showWriter.putMany('cues', relinked);
      s.showWriter.remove(
        'cues',
        doomed.map((cue) => ({ id: cue.id, before: cue })),
      );
    });
    const first = doomed[0] as CueRecord;
    ctx.recorder.summary =
      doomed.length === 1
        ? `Deleted ${cueLabel(first)}`
        : `Deleted ${plural(doomed.length, 'cue')}`;
    return { cueIds: ids };
  });

  registry.register(cueMove, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCue(s, input.cueId);
    const number = normalizeCueNumber(input.number);
    assertCueNumberFree(s.program.cues(current.cuelistId), number, current.id);
    const next = s.atomic(() => s.putCue({ ...current, number }, current));
    ctx.recorder.summary = `Moved cue ${current.number} to ${number}`;
    return next;
  });

  registry.register(cueSetMode, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCue(s, input.cueId);
    const next = s.atomic(() => s.putCue({ ...current, mode: input.mode }, current));
    ctx.recorder.summary = `Set ${cueLabel(current)} to ${input.mode}`;
    return next;
  });

  registry.register(cueSetTiming, (input, ctx) => {
    const s = openProgramSession(ctx);
    const current = requireCue(s, input.cueId);
    if (input.trigger) assertTriggerValid(requireCuelist(s, current.cuelistId), input.trigger);
    const changed = cueRecordSchema.parse({
      ...current,
      ...(input.timing ? { timing: applyTimingPatch(current.timing, input.timing) } : {}),
      ...(input.trigger ? { trigger: input.trigger } : {}),
    });
    const next = s.atomic(() => s.putCue(changed, current));
    ctx.recorder.summary = `Changed timing of ${cueLabel(current)}`;
    return next;
  });

  registry.register(cueRenumber, (input, ctx) => {
    const s = openProgramSession(ctx);
    const list = requireCuelist(s, input.cuelistId);
    const cues = s.program.cues(list.id);
    const numbers = sequenceCueNumbers(cues.length, input.start, input.step);
    if (!numbers) {
      throw BeaconError.validation('The renumbered cues would exceed the highest cue number', [
        { path: ['step'], message: 'start and step are too large for this many cues' },
      ]);
    }
    const next = cues.map((cue, i) => ({ ...cue, number: numbers[i] as string }));
    s.atomic(() =>
      s.showWriter.putMany(
        'cues',
        next.map((after, i) => ({ after, before: cues[i] })),
      ),
    );
    ctx.recorder.summary = `Renumbered ${plural(cues.length, 'cue')} in ${cuelistLabel(list)}`;
    return { cuelistId: list.id, cues: next };
  });
}
