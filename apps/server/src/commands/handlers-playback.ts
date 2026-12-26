import {
  BeaconError,
  COLOR_ATTRIBUTE,
  cuelistBack,
  cuelistGo,
  cuelistJump,
  cuelistPause,
  cuelistRelease,
  cuelistReleaseAll,
  cuelistSetMaster,
  effectInstanceSchema,
  expandPresetEffects,
  fixturePark,
  fixtureUnpark,
  masterBlackoutToggle,
  masterGrandSet,
  playbackRestoreHouseLook,
  programmerApplyPreset,
  programmerClear,
  programmerClearEffects,
  programmerHighlight,
  programmerRemoveEffect,
  programmerSetEffect,
  programmerSetAttribute,
  programmerSetColor,
  programmerSetValues,
  programmerSetIntensity,
  programmerSetMode,
  presetRefFixtures,
  presetRefsOf,
  selectionAdd,
  selectionClear,
  selectionNext,
  selectionPrev,
  selectionSet,
  summarizeActor,
  tempoSet,
  tempoTap,
  plainValues,
  valuesOver,
} from '@beacon/core';
import type {
  AttributeValue,
  AttributeValues,
  CommandRegistry,
  EffectInstance,
  FixtureValues,
  CuelistId,
  CueId,
  Id,
  Preset,
  ProgrammerBuffer,
  PresetUnlinked,
  ProgrammerMode,
  VenueId,
} from '@beacon/core';
import type { CompiledShow } from '../playback/program-service.js';
import type { RelativeChange } from '../playback/programmer-service.js';
import { presetRefKey } from '../playback/values.js';
import { isTimecodeActor } from '../timecode/timecode-service.js';
import { PlaybackService } from '../playback/playback-service.js';
import type { ServerContext } from '../services.js';
import { assertNoOverlap, editEffect, targetFixtures } from '../playback/effect-edit.js';
import { UnlinkTally } from '../playback/unlink.js';
import { checkPresetEffects, holdEffect, holdMaster, refuse } from '../limits/enforce.js';
import type { LimitCheck } from '../limits/enforce.js';
import { limitCheckFor, openProgramReader } from './program-support.js';
import { listSome } from './rig-support.js';

/** The compiled open show, compiling pending changes first. */
function compiledShow(ctx: ServerContext): CompiledShow {
  const compiled = ctx.services.program.ensureFresh();
  if (!compiled?.showId) throw BeaconError.conflict('No show is open. Open a show first.');
  return compiled;
}

function presetLookup(ctx: ServerContext): (id: string) => Preset | undefined {
  const { program } = openProgramReader(ctx.services);
  const cache = new Map<string, Preset | undefined>();
  return (id) => {
    if (!cache.has(id)) cache.set(id, program.preset(id));
    return cache.get(id);
  };
}

/** What the caller's changes to Live are checked against. */
function limitCheck(ctx: ServerContext): LimitCheck {
  const check = limitCheckFor(ctx, openProgramReader(ctx.services));
  const { playback, programmer } = ctx.services;
  const cues = playback.cueValues();
  const live = programmer.values(ctx.actor) as Record<string, AttributeValues | undefined>;
  return {
    ...check,
    under: (id) => valuesOver(cues(id), plainValues(live[id] ?? {}, id, check.source)),
  };
}

/**
 * Refuse effects that fight with what the caller's Live (or blind) buffer plays. `candidates` are
 * the new effects, `values` and `effects` what they would run with.
 */
function assertNoEffectOverlap(
  compiled: CompiledShow,
  candidates: readonly EffectInstance[],
  values: FixtureValues,
  effects: readonly EffectInstance[],
): void {
  const fromPresets = expandPresetEffects(
    presetRefsOf(values),
    compiled.ctx,
    presetRefFixtures(values),
  ).map((p) => p.effect);
  // A copy of a preset's effect gives way when that preset is applied again.
  const own = effects.filter(
    (fx) => !(fx.unlinkedFrom && candidates.some((c) => c.id.startsWith(`${fx.unlinkedFrom}:`))),
  );
  assertNoOverlap(compiled, candidates, [...fromPresets, ...own]);
}

/** Change or remove one effect of the caller's buffer; `null` when it does not play there. */
function editLiveEffect(
  ctx: ServerContext,
  compiled: CompiledShow,
  effectId: string,
  next: EffectInstance | null,
  fixtureIds: readonly string[] | undefined,
): { stored: EffectInstance | null; unlinked: { unlinked?: PresetUnlinked[] } } | null {
  const { programmer, system } = ctx.services;
  const lookup = presetLookup(ctx);
  const tally = new UnlinkTally();
  const effects = programmer.effects(ctx.actor);
  const result = editEffect(
    { values: programmer.values(ctx.actor), effects, playing: effects },
    effectId,
    next,
    fixtureIds,
    {
      mode: system.settings.get('presets.unlink'),
      source: { preset: lookup, profileOf: (id) => compiled.ctx.fixtures.get(id)?.profileId },
      colorModel: (id) => compiled.ctx.index.colorModel(id),
      fixturesOf: (targets) => targetFixtures(targets, compiled),
      tally,
    },
  );
  if (!result) return null;
  let { stored } = result;
  if (stored) {
    assertNoEffectOverlap(compiled, [stored], result.values, result.effects);
    const before = effects.find((fx) => fx.id === effectId);
    stored = holdEffect(ctx, limitCheck(ctx), stored, { values: result.values, before });
  }
  const { id } = result.stored ?? {};
  programmer.replaceContent(
    ctx.actor,
    result.values,
    result.effects.map((fx) => (stored && fx.id === id ? stored : fx)),
  );
  return { stored, unlinked: tally.output(lookup) };
}

/** Fixtures a programmer command edits: those given, else the caller's selection. */
function targets(
  ctx: ServerContext,
  compiled: CompiledShow,
  fixtureIds: readonly string[] | undefined,
): string[] {
  const { programmer } = ctx.services;
  if (fixtureIds === undefined) {
    const selection = programmer.selection(ctx.actor);
    if (selection.length === 0) {
      throw BeaconError.conflict(
        'No fixtures selected. Select fixtures (selection.set) or pass fixtureIds.',
      );
    }
    return [...selection];
  }
  return programmer.expand({ fixtureIds }, compiled);
}

interface EditResult {
  applied: number;
  skipped: Id<'Fixture'>[];
  mode: ProgrammerMode;
  unlinked?: PresetUnlinked[];
}

function editResult(
  ctx: ServerContext,
  result: { applied: string[]; skipped: string[] },
): EditResult {
  return {
    applied: result.applied.length,
    skipped: result.skipped as Id<'Fixture'>[],
    mode: ctx.services.programmer.mode(ctx.actor),
  };
}

function selectionResult(ctx: ServerContext): Pick<ProgrammerBuffer, 'selection' | 'stepping'> {
  const view = ctx.services.programmer.view(ctx.actor);
  return { selection: [...view.selection], stepping: view.stepping };
}

function setValue(
  ctx: ServerContext,
  fixtureIds: readonly string[] | undefined,
  key: string,
  value: AttributeValue | RelativeChange,
): EditResult {
  const { programmer } = ctx.services;
  programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
  const compiled = compiledShow(ctx);
  const ids = targets(ctx, compiled, fixtureIds);
  const lookup = presetLookup(ctx);
  if (value.kind === 'preset' && !lookup(value.presetId)) {
    throw BeaconError.notFound('Preset not found', { presetId: value.presetId });
  }
  const mode = ctx.services.system.settings.get('presets.unlink');
  const check = limitCheck(ctx);
  if (value.kind === 'preset') {
    const next = Object.fromEntries(ids.map((id) => [id, { [key]: value }]));
    checkPresetEffects(ctx, check, next, programmer.values(ctx.actor));
  }
  const result = programmer.setValue(ctx.actor, compiled, ids, key, value, lookup, mode, check);
  ctx.limitHits.push(...result.hits);
  return { ...editResult(ctx, result), ...result.unlinked.output(lookup) };
}

/** Bind the programmer, selection, parking and playback transport commands. */
export function registerPlaybackHandlers(registry: CommandRegistry<ServerContext>): void {
  // ---- selection ---------------------------------------------------------------------------

  registry.register(selectionSet, (input, ctx) => {
    const compiled = compiledShow(ctx);
    ctx.services.programmer.setSelection(
      ctx.actor,
      ctx.services.programmer.expand(input, compiled),
    );
    return selectionResult(ctx);
  });

  registry.register(selectionAdd, (input, ctx) => {
    const compiled = compiledShow(ctx);
    ctx.services.programmer.addSelection(
      ctx.actor,
      ctx.services.programmer.expand(input, compiled),
    );
    return selectionResult(ctx);
  });

  registry.register(selectionClear, (_input, ctx) => {
    ctx.services.programmer.setSelection(ctx.actor, []);
    return selectionResult(ctx);
  });

  registry.register(selectionNext, (_input, ctx) => {
    ctx.services.programmer.step(ctx.actor, 1);
    return selectionResult(ctx);
  });

  registry.register(selectionPrev, (_input, ctx) => {
    ctx.services.programmer.step(ctx.actor, -1);
    return selectionResult(ctx);
  });

  // ---- programmer --------------------------------------------------------------------------

  registry.register(programmerSetAttribute, (input, ctx) =>
    setValue(ctx, input.fixtureIds, input.attribute, input.value),
  );

  registry.register(programmerSetValues, (input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    const compiled = compiledShow(ctx);
    const { accepted, count, skipped } = programmer.acceptable(compiled, input.values);
    const check = limitCheck(ctx);
    const effects = (input.effects ?? []).map((fx) =>
      holdEffect(ctx, check, fx, { values: input.values }),
    );
    checkPresetEffects(ctx, check, input.values, programmer.values(ctx.actor));
    if (count === 0 && effects.length === 0) {
      throw BeaconError.conflict('None of the fixtures has the attributes being pasted', {
        fixtureIds: skipped.slice(0, 20),
      });
    }
    const lookup = presetLookup(ctx);
    for (const own of Object.values(accepted as Record<string, Record<string, AttributeValue>>)) {
      for (const value of Object.values(own)) {
        if (value.kind === 'preset' && !lookup(value.presetId)) {
          throw BeaconError.notFound('Preset not found', { presetId: value.presetId });
        }
      }
    }
    const unlinkMode = ctx.services.system.settings.get('presets.unlink');
    const { unlinked, hits } = programmer.setValues(
      ctx.actor,
      compiled,
      accepted,
      effects,
      lookup,
      unlinkMode,
      check,
    );
    ctx.limitHits.push(...hits);
    return {
      applied: count,
      skipped: skipped as Id<'Fixture'>[],
      mode: programmer.mode(ctx.actor),
      ...unlinked.output(lookup),
    };
  });

  registry.register(programmerSetIntensity, (input, ctx) =>
    setValue(ctx, input.fixtureIds, 'Dimmer', { kind: 'raw', value: input.level }),
  );

  registry.register(programmerSetColor, (input, ctx) =>
    setValue(ctx, input.fixtureIds, COLOR_ATTRIBUTE, { kind: 'color', color: input.color }),
  );

  registry.register(programmerApplyPreset, (input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    const compiled = compiledShow(ctx);
    const lookup = presetLookup(ctx);
    const preset = lookup(input.presetId);
    if (!preset) throw BeaconError.notFound('Preset not found', { presetId: input.presetId });
    const ids = targets(ctx, compiled, input.fixtureIds);
    if ((preset.effects ?? []).length > 0) {
      // The values as they will be: the preset referenced (replacing the category's reference).
      const key = presetRefKey(preset.category);
      const next: Record<string, AttributeValues> = {};
      const current = programmer.values(ctx.actor) as Record<string, AttributeValues | undefined>;
      for (const f in current) if (current[f]) next[f] = { ...current[f] };
      for (const f of ids) {
        next[f] = { ...next[f], [key]: { kind: 'preset', presetId: preset.id } };
      }
      const fixtures = presetRefFixtures(next);
      const mine = expandPresetEffects(
        new Map([[preset.id as string, true]]),
        compiled.ctx,
        fixtures,
      );
      assertNoEffectOverlap(
        compiled,
        mine.map((p) => p.effect),
        next,
        programmer.effects(ctx.actor),
      );
    }
    const check = limitCheck(ctx);
    const ref = {
      [presetRefKey(preset.category)]: { kind: 'preset' as const, presetId: preset.id },
    };
    const next = Object.fromEntries(ids.map((id) => [id, ref]));
    checkPresetEffects(ctx, check, next, programmer.values(ctx.actor));
    const result = programmer.applyPreset(ctx.actor, compiled, preset, ids, lookup, check);
    ctx.limitHits.push(...result.hits);
    return editResult(ctx, result);
  });

  registry.register(programmerHighlight, (input, ctx) => {
    ctx.services.programmer.assertMayUse(ctx.actor, 'live');
    ctx.services.programmer.setHighlight(
      ctx.actor,
      input.on,
      ctx.services.limits.exempt(ctx.actor),
    );
    return { highlight: input.on };
  });

  registry.register(programmerClear, (input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    return { cleared: programmer.clear(ctx.actor, input.fadeSec ?? 0) };
  });

  registry.register(programmerSetEffect, (input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    const compiled = compiledShow(ctx);
    if (input.replaces !== undefined || input.fixtureIds !== undefined) {
      const id = input.replaces ?? input.effect.id;
      const edited = editLiveEffect(ctx, compiled, id, input.effect, input.fixtureIds);
      if (!edited?.stored) throw BeaconError.notFound('Effect not found', { effectId: id });
      return { effect: edited.stored, mode: programmer.mode(ctx.actor), ...edited.unlinked };
    }
    const given = input.effect.targets;
    const fixtureIds = given.fixtureIds ?? [];
    let targets = given;
    if (!given.groupId && fixtureIds.length === 0) {
      // A template: apply it to what the caller has selected.
      const selection = programmer.selection(ctx.actor);
      if (selection.length === 0) {
        throw BeaconError.conflict(
          'The effect has no targets and nothing is selected. Select fixtures (selection.set) or give targets.',
        );
      }
      targets = { fixtureIds: [...selection] as Id<'Fixture'>[] };
    } else {
      // Unknown groups and fixtures are NOT_FOUND.
      programmer.expand({ fixtureIds, groupIds: given.groupId ? [given.groupId] : [] }, compiled);
    }
    const effect = effectInstanceSchema.parse({ ...input.effect, targets });
    assertNoEffectOverlap(
      compiled,
      [effect],
      programmer.values(ctx.actor),
      programmer.effects(ctx.actor),
    );
    const held = holdEffect(ctx, limitCheck(ctx), effect, { values: {} });
    programmer.setEffect(ctx.actor, held);
    return { effect: held, mode: programmer.mode(ctx.actor) };
  });

  registry.register(programmerRemoveEffect, (input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    const own = programmer.effects(ctx.actor).some((fx) => fx.id === input.effectId);
    if (own && input.fixtureIds === undefined) {
      return { removed: programmer.removeEffect(ctx.actor, input.effectId) };
    }
    const edited = editLiveEffect(ctx, compiledShow(ctx), input.effectId, null, input.fixtureIds);
    return { removed: edited !== null, ...edited?.unlinked };
  });

  registry.register(programmerClearEffects, (_input, ctx) => {
    const { programmer } = ctx.services;
    programmer.assertMayUse(ctx.actor, programmer.mode(ctx.actor));
    return { cleared: programmer.clearEffects(ctx.actor) };
  });

  registry.register(programmerSetMode, (input, ctx) => {
    ctx.services.programmer.assertMayUse(ctx.actor, input.mode);
    ctx.services.programmer.setMode(ctx.actor, input.mode);
    return { mode: input.mode };
  });

  // ---- parked values -----------------------------------------------------------------------

  registry.register(fixturePark, (input, ctx) => {
    const { services } = ctx;
    const compiled = compiledShow(ctx);
    const venueId = compiled.venueId as VenueId;
    const missing = [...new Set(input.fixtureIds)].filter((id) => !compiled.ctx.fixtures.has(id));
    if (missing.length > 0) {
      throw BeaconError.notFound(`Unknown fixtures: ${listSome(missing)}`, { ids: missing });
    }
    const offending = Object.entries(input.values).filter(([, v]) => v.kind === 'preset');
    if (offending.length > 0) {
      throw BeaconError.validation('Parked values must be raw, capability or color values', [
        { path: ['values'], message: 'preset references cannot be parked' },
      ]);
    }
    const venue = services.catalog.venues.require(venueId);
    const parked: Record<string, Record<string, AttributeValue>> = {
      ...(venue.settings.parked as Record<string, Record<string, AttributeValue>>),
    };
    for (const id of input.fixtureIds) parked[id] = { ...parked[id], ...input.values };
    const saved = services.catalog.venues.setParked(venueId, parked);
    return { venueId, parked: saved.settings.parked };
  });

  registry.register(fixtureUnpark, (input, ctx) => {
    const { services } = ctx;
    const compiled = compiledShow(ctx);
    const venueId = compiled.venueId as VenueId;
    const venue = services.catalog.venues.require(venueId);
    const current = venue.settings.parked as Record<string, Record<string, AttributeValue>>;
    const next: Record<string, Record<string, AttributeValue>> = {};
    const ids = input.fixtureIds ? new Set<string>(input.fixtureIds) : null;
    const attributes = input.attributes ? new Set<string>(input.attributes) : null;
    for (const [fixtureId, values] of Object.entries(current)) {
      if (ids && !ids.has(fixtureId)) {
        next[fixtureId] = values;
        continue;
      }
      if (!attributes) continue; // all of this fixture's parked values go
      const kept = Object.fromEntries(
        Object.entries(values).filter(([key]) => !attributes.has(key)),
      );
      if (Object.keys(kept).length > 0) next[fixtureId] = kept;
    }
    const saved = services.catalog.venues.setParked(venueId, next);
    return { venueId, parked: saved.settings.parked };
  });

  // ---- playback ----------------------------------------------------------------------------

  registry.register(cuelistGo, async (input, { actor, services }) => {
    const { def } = services.playback.require(input.cuelistId);
    if (def.cues.length === 0) throw BeaconError.conflict('The cuelist has no cues');
    services.restorePoints.noteGo(def);
    return services.playback.transport(
      def,
      () => services.engine.go(def.id, summarizeActor(actor)),
      services.playback.predictGo(def),
    );
  });

  registry.register(cuelistBack, async (input, { actor, services }) => {
    const { def } = services.playback.require(input.cuelistId);
    return services.playback.transport(
      def,
      () => services.engine.back(def.id, summarizeActor(actor)),
      services.playback.predictBack(def),
    );
  });

  registry.register(cuelistPause, async (input, { services }) => {
    const { def } = services.playback.require(input.cuelistId);
    const paused = await services.playback.pause(
      def,
      () => services.engine.pause(def.id, input.paused),
      input.paused,
    );
    const cueId = services.playback.activeCueOf(def.id);
    const cue = cueId ? def.cues.find((c) => c.id === cueId) : undefined;
    return {
      cuelistId: def.id as Id<'Cuelist'>,
      activeCueId: (cue?.id ?? null) as Id<'Cue'> | null,
      activeCueNumber: cue?.number ?? null,
      paused,
    };
  });

  registry.register(cuelistJump, async (input, { actor, services }) => {
    const { def } = services.playback.require(input.cuelistId);
    const index = PlaybackService.cueIndexOf(def, input);
    const cue = def.cues[index];
    if (!cue) {
      throw BeaconError.notFound('Cue not found in this cuelist', {
        cuelistId: def.id,
        ...(input.cueId !== undefined ? { cueId: input.cueId } : { cueNumber: input.cueNumber }),
      });
    }
    services.restorePoints.noteGo(def);
    return services.playback.transport(
      def,
      () => services.engine.jump(def.id, index, summarizeActor(actor), !isTimecodeActor(actor)),
      {
        cueId: cue.id,
      },
    );
  });

  registry.register(cuelistRelease, async (input, { actor, services }) => {
    const { def } = services.playback.require(input.cuelistId);
    return services.playback.transport(
      def,
      () => services.engine.release(def.id, input.releaseTimeSec, summarizeActor(actor)),
      { cueId: null },
    );
  });

  registry.register(cuelistReleaseAll, (_input, { actor, services }) => {
    const released = services.playback.activeCount();
    services.engine.releaseAll(undefined, summarizeActor(actor));
    return { released };
  });

  registry.register(cuelistSetMaster, (input, ctx) => {
    const { services } = ctx;
    const { def } = services.playback.require(input.cuelistId);
    const level = holdMaster(ctx, def.id, def.name, input.level);
    services.engine.setCuelistMaster(def.id, level);
    return { cuelistId: input.cuelistId, level };
  });

  registry.register(masterGrandSet, (input, ctx) => {
    const level = holdMaster(ctx, 'grand', 'Grand master', input.level);
    ctx.services.playback.setGrandMaster(level);
    return { level };
  });

  registry.register(masterBlackoutToggle, (input, ctx) => {
    const { services } = ctx;
    const on = input.on ?? !services.live.blackout;
    if (on && services.limits.master('grand')?.blackout === 'deny') {
      const hit = {
        ruleId: 'grand',
        ruleName: 'Grand master',
        fixtureId: '',
        attribute: 'Blackout',
        asked: 1,
        allowed: 0,
      };
      if (!services.limits.exempt(ctx.actor)) {
        refuse(ctx, [{ ...hit, outcome: 'refused' }], 'Blackout is not allowed here');
      }
      ctx.limitHits.push({ ...hit, outcome: 'override' });
    }
    services.playback.setBlackout(on);
    return { blackout: on };
  });

  registry.register(tempoSet, (input, { services }) => ({
    bpm: services.playback.setTempo(input.bpm),
  }));

  registry.register(tempoTap, async (_input, { services }) => ({
    bpm: await services.playback.tap(),
  }));

  registry.register(playbackRestoreHouseLook, async (_input, { actor, services }) => {
    const compiled = services.program.ensureFresh();
    if (!compiled?.showId || !compiled.venueId) {
      throw BeaconError.conflict('No show is open, so there is no house look to restore');
    }
    const venue = services.catalog.venues.require(compiled.venueId);
    const target = venue.settings.houseLook;
    if (!target) {
      throw BeaconError.conflict(
        `Venue "${venue.name}" has no house look. Choose one with venue.setHouseLook.`,
      );
    }
    const def = compiled.program.cuelists.find((list) => list.number === target.cuelistNumber);
    if (!def) {
      throw BeaconError.conflict(
        `The house look's cuelist ${target.cuelistNumber} does not exist in the open show`,
        { cuelistNumber: target.cuelistNumber },
      );
    }
    const index =
      target.cueNumber === undefined
        ? def.cues.length > 0
          ? 0
          : -1
        : PlaybackService.cueIndexOf(def, { cueNumber: target.cueNumber });
    const cue = def.cues[index];
    if (!cue) {
      throw BeaconError.conflict(
        target.cueNumber === undefined
          ? `The house look's cuelist "${def.name}" has no cues`
          : `The house look's cue ${target.cueNumber} does not exist in cuelist "${def.name}"`,
        { cuelistNumber: target.cuelistNumber, cueNumber: target.cueNumber ?? null },
      );
    }
    const releaseSec = services.system.settings.get('playback.restoreHouseReleaseSec');
    const by = summarizeActor(actor);
    // The engine runs its commands in order: everything is released, then the house cue is
    // jumped to (a jump into the cuelist that was just released starts it again).
    await services.playback.transport(
      def,
      () => {
        services.engine.releaseAll(releaseSec, by);
        services.engine.jump(def.id, index, by);
      },
      { cueId: cue.id },
    );
    return { cuelistId: def.id as CuelistId, cueId: cue.id as CueId };
  });
}
