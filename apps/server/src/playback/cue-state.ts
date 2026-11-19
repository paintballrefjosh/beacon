import {
  BeaconError,
  compileEffects,
  compileSlotValues,
  expandPresetEffects,
  fixtureVisualState,
  lookToValues,
  presetRefsOf,
  resolveCueState,
  serializeProgramEffect,
} from '@beacon/core';
import type {
  Actor,
  AttributeValue,
  AttributeValues,
  CueLook,
  Diagnostic,
  FixtureValues,
  LookEffect,
  Preset,
  ProgramContext,
  StatePreview,
} from '@beacon/core';
import { openProgramReader } from '../commands/program-support.js';
import type { Services } from '../services.js';
import type { CompiledShow } from './program-service.js';
import { mergeFixtureValues } from './values.js';

type Merge = 'none' | 'live';

/** The slot values a preview starts from: defaults, or what is live now (`merged: 'live'`). */
function baseValues(services: Services, compiled: CompiledShow, merged: Merge): Float32Array {
  const { slots } = compiled.program;
  const out = new Float32Array(slots.length);
  const live = merged === 'live' ? services.engine.getSlotValues() : null;
  if (live && live.programVersion === compiled.version && live.values.length === slots.length) {
    out.set(live.values);
    return out;
  }
  for (let i = 0; i < slots.length; i++) out[i] = slots[i]?.default ?? 0;
  return out;
}

function applyNamed(
  out: Float32Array,
  compiled: CompiledShow,
  values: Readonly<Record<string, number>>,
): void {
  for (const key in values) {
    const i = compiled.ctx.index.indexOfKey(key);
    if (i >= 0) out[i] = values[key] as number;
  }
}

/** Compile effects for a preview and convert them to their JSON form. */
function programEffectsOf(
  effects: readonly LookEffect[],
  ctx: ProgramContext,
  diagnostics: Diagnostic[],
): StatePreview['programEffects'] {
  return compileEffects(
    effects.map((e) => e.effect),
    ctx,
    diagnostics,
  ).map((fx) => serializeProgramEffect(fx, ctx.slots));
}

function requireOpen(services: Services): CompiledShow {
  const compiled = services.program.ensureFresh();
  if (!compiled?.showId) throw BeaconError.conflict('No show is open');
  return compiled;
}

/**
 * `GET /cuelists/{id}/cues/{cueId}/state` (SPEC §5.4): the resolved state of a cue without
 * playing it. Reads the cuelist fresh from the database and the slot layout from the program
 * (compiling first if a change is pending), so a cue that was just recorded previews correctly.
 */
export function computeCueState(
  services: Services,
  cuelistId: string,
  cueId: string,
  merged: Merge,
): StatePreview {
  const compiled = requireOpen(services);
  const { program: reader } = openProgramReader(services);
  const list = reader.cuelistWithCues(cuelistId);
  if (!list) throw BeaconError.notFound('Cuelist not found', { cuelistId });
  if (!list.cues.some((c) => c.id === cueId)) {
    throw BeaconError.notFound('Cue not found in this cuelist', { cuelistId, cueId });
  }
  const state = resolveCueState(list, cueId, compiled.ctx);
  if (!state) throw BeaconError.notFound('Cue not found', { cueId });

  const values = baseValues(services, compiled, merged);
  applyNamed(values, compiled, state.slotValues);
  applyNamed(values, compiled, state.heldSlotValues);
  return {
    programVersion: compiled.version,
    merged,
    cuelistId: list.id,
    cueId: state.cueId,
    cueNumber: state.cueNumber,
    cueIndex: state.cueIndex,
    look: state.look as StatePreview['look'],
    effects: state.effects.map((e) => ({
      effect: e.effect,
      source: e.source,
      ...(e.presetId === undefined ? {} : { presetId: e.presetId }),
    })),
    programEffects: state.programEffects.map((fx) =>
      serializeProgramEffect(fx, compiled.ctx.slots),
    ),
    released: state.released,
    held: state.held as StatePreview['held'],
    slotValues: state.slotValues,
    heldSlotValues: state.heldSlotValues,
    fixtures: fixtureVisualState(values, compiled.visual) as StatePreview['fixtures'],
    diagnostics: state.diagnostics,
  } as StatePreview;
}

/**
 * `GET /preview/programmer` (SPEC §5.4): the caller's programmer buffer applied over the look
 * of its blind target cue (or over the defaults / what is live with `merged: 'live'` when there
 * is no cue target), without touching the output.
 */
export function computeProgrammerPreview(
  services: Services,
  actor: Actor,
  merged: Merge,
): StatePreview {
  const compiled = requireOpen(services);
  const { program: reader } = openProgramReader(services);
  const buffer = services.programmer.view(actor);

  let base: StatePreview | null = null;
  if (buffer.target?.kind === 'cue') {
    try {
      base = computeCueState(services, buffer.target.cuelistId, buffer.target.cueId, merged);
    } catch (error) {
      if (!BeaconError.is(error) || error.code !== 'NOT_FOUND') throw error;
    }
  }

  const values = baseValues(services, compiled, merged);
  if (base) {
    applyNamed(values, compiled, base.slotValues);
    applyNamed(values, compiled, base.heldSlotValues);
  }

  // Resolve the programmer over the base look, fixture by fixture, so preset references and
  // colour intents win over the cue's explicit values exactly as recording would store them.
  const presets = new Map<string, Preset | undefined>();
  const lookup = (id: string): Preset | undefined => {
    if (!presets.has(id)) presets.set(id, reader.preset(id));
    return presets.get(id);
  };
  const profileOf = (fixtureId: string): string | undefined =>
    compiled.ctx.fixtures.get(fixtureId)?.profileId;
  const baseValuesByFixture: Record<string, AttributeValues> = {};
  for (const fixtureId of Object.keys(buffer.values)) {
    const look = (base?.look as CueLook | undefined)?.[fixtureId];
    if (look) baseValuesByFixture[fixtureId] = lookToValues(look);
  }
  const combined: FixtureValues = mergeFixtureValues(
    baseValuesByFixture,
    buffer.values,
    profileOf,
    lookup,
  );
  const touched: Record<string, AttributeValues> = {};
  for (const fixtureId of Object.keys(buffer.values)) {
    touched[fixtureId] = (combined as Record<string, AttributeValues>)[
      fixtureId
    ] as AttributeValues;
  }
  const diagnostics = [...(base?.diagnostics ?? [])];
  const { slots, values: slotVals } = compileSlotValues(touched, compiled.ctx, diagnostics);
  for (let k = 0; k < slots.length; k++) values[slots[k] as number] = slotVals[k] as number;

  // Look: the base look with the programmer's entries marked as such.
  const look: Record<
    string,
    Record<string, { value: AttributeValue; source: { kind: string } }>
  > = JSON.parse(JSON.stringify(base?.look ?? {})) as never;
  for (const fixtureId of Object.keys(buffer.values)) {
    const own = (buffer.values as Record<string, AttributeValues>)[fixtureId] as AttributeValues;
    const entries = (look[fixtureId] ??= {});
    const merged2 = (combined as Record<string, AttributeValues>)[fixtureId] as AttributeValues;
    for (const key of Object.keys(entries)) if (!(key in merged2)) delete entries[key];
    for (const key of Object.keys(own)) {
      entries[key] = { value: own[key] as AttributeValue, source: { kind: 'programmer' } };
    }
  }

  // Effects: the target cue's, then FX presets the programmer's values reference, then the
  // programmer's own (an effect with the same id replaces the cue's).
  const programmerEffects: LookEffect[] = buffer.effects.map((effect) => ({
    effect,
    source: { kind: 'programmer' as const },
  }));
  const taken = new Set(programmerEffects.map((e) => e.effect.id as string));
  const effects: LookEffect[] = (base?.effects ?? []).filter((e) => !taken.has(e.effect.id));
  const known = new Set([...taken, ...effects.map((e) => e.effect.id as string)]);
  const refs = new Map(
    [...presetRefsOf(buffer.values).keys()].map((id) => [id, { kind: 'programmer' as const }]),
  );
  for (const p of expandPresetEffects(refs, compiled.ctx)) {
    if (known.has(p.effect.id)) continue;
    known.add(p.effect.id);
    effects.push({ effect: p.effect, source: p.tag, presetId: p.presetId });
  }
  effects.push(...programmerEffects);

  const slotValueMap: Record<string, number> = { ...(base?.slotValues ?? {}) };
  for (let k = 0; k < slots.length; k++) {
    const slot = compiled.program.slots[slots[k] as number];
    if (slot) slotValueMap[slot.key] = slotVals[k] as number;
  }

  return {
    programVersion: compiled.version,
    merged,
    cuelistId: base?.cuelistId ?? null,
    cueId: base?.cueId ?? null,
    cueNumber: base?.cueNumber ?? null,
    cueIndex: base?.cueIndex ?? null,
    look: look as StatePreview['look'],
    effects,
    programEffects: programEffectsOf(effects, compiled.ctx, diagnostics),
    released: base?.released ?? [],
    held: base?.held ?? {},
    slotValues: slotValueMap,
    heldSlotValues: base?.heldSlotValues ?? {},
    fixtures: fixtureVisualState(values, compiled.visual) as StatePreview['fixtures'],
    diagnostics,
  };
}
