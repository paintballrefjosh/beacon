import {
  BeaconError,
  attributeFamily,
  newId,
  parseAttributeKey,
  resolveCueState,
} from '@beacon/core';
import type { AttributeValues, EffectInstance, PresetFamily } from '@beacon/core';
import { openProgramReader } from '../commands/program-support.js';
import type { Services } from '../services.js';
import type { CompiledShow } from './program-service.js';

/**
 * The "current values" a preset is recorded from (SPEC §4.6), per fixture and attribute, as
 * `raw` values keyed by attribute (`ColorAdd_R`, `Pan`, `ColorAdd_R.3`, ...): either what is
 * playing now ({@link readOutputValues}) or what one cue resolves to ({@link readCueValues}).
 */

/** Values are rounded to 5 decimals (finer than a 16-bit channel step, coarser than float noise). */
const round5 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 1e5) / 1e5;

/** How often a read is repeated when the program is recompiled while the engine answers. */
const ATTEMPTS = 3;

export interface ValueReadOptions {
  /** Fixtures to read; `null` reads every fixture of the show. */
  fixtureIds: ReadonlySet<string> | null;
  /** The value families to keep. */
  families: ReadonlySet<PresetFamily>;
}

function requireShow(services: Services): CompiledShow {
  const compiled = services.program.ensureFresh();
  if (!compiled?.showId) throw BeaconError.conflict('No show is open. Open a show first.');
  return compiled;
}

/** The values of the chosen fixtures' slots of the ticked families; `valueOf` may have none. */
function collect(
  compiled: CompiledShow,
  options: ValueReadOptions,
  valueOf: (index: number) => number | undefined,
): Record<string, AttributeValues> {
  const { slots } = compiled.program;
  const out: Record<string, AttributeValues> = {};
  const visit = (index: number): void => {
    const slot = slots[index];
    if (!slot) return;
    if (options.fixtureIds && !options.fixtureIds.has(slot.fixtureId)) return;
    if (!options.families.has(attributeFamily(parseAttributeKey(slot.attribute).attribute))) return;
    const value = valueOf(index);
    if (value === undefined) return;
    (out[slot.fixtureId] ??= {})[slot.attribute] = { kind: 'raw', value: round5(value) };
  };
  if (options.fixtureIds) {
    for (const fixtureId of options.fixtureIds) {
      for (const index of compiled.ctx.index.fixtureSlots(fixtureId)) visit(index);
    }
  } else {
    for (let i = 0; i < slots.length; i++) visit(i);
  }
  return out;
}

/**
 * What is playing now: the engine's merged slot values (cuelists, fades in progress, effects,
 * the Live layer, parked values) **before the masters**. The engine computes them on request
 * with every cuelist master at full and without the Grand Master and Blackout, so intensity is
 * exact whatever the masters are, including 0. Every slot of a ticked family of a chosen
 * fixture is a real value, so a fixture at zero intensity is returned too.
 *
 * Throws CONFLICT when the output is not ready (no show, program still loading).
 */
export async function readOutputValues(
  services: Services,
  options: ValueReadOptions,
): Promise<Record<string, AttributeValues>> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const compiled = requireShow(services);
    const snapshot = await services.engine.readPreMasterValues();
    if (
      snapshot &&
      snapshot.programVersion === compiled.version &&
      snapshot.values.length === compiled.program.slots.length
    ) {
      return collect(compiled, options, (index) => snapshot.values[index]);
    }
  }
  throw BeaconError.conflict('The output is still starting. Try again in a moment.');
}

export interface CueValues {
  byFixture: Record<string, AttributeValues>;
  /** The effects the cue runs, with ids a preset can store. */
  effects: EffectInstance[];
  /** `cue 3 in cuelist 1 "Worship Set"`, for messages and the audit summary. */
  label: string;
}

/**
 * What one cue resolves to, running or not, with the same resolver as the cue contents view
 * (`resolveCuelist`, through `resolveCueState`): the values it sets and the ones it carries
 * from earlier cues (tracked, or held), with preset references and color intents resolved to
 * slot values. Released fixtures and attributes the cue neither sets nor carries are left out.
 * Masters, Live and parked values play no part.
 */
export function readCueValues(
  services: Services,
  cueId: string,
  options: ValueReadOptions,
): CueValues {
  const compiled = requireShow(services);
  const { program } = openProgramReader(services);
  const cue = program.cue(cueId);
  const list = cue ? program.cuelistWithCues(cue.cuelistId) : undefined;
  const state = list ? resolveCueState(list, cueId, compiled.ctx) : undefined;
  if (!list || !state) throw BeaconError.notFound('Cue not found', { cueId });

  const values: Record<string, number> = { ...state.heldSlotValues, ...state.slotValues };
  const byFixture = collect(compiled, options, (index) => {
    const slot = compiled.program.slots[index];
    return slot ? values[slot.key] : undefined;
  });

  // Effects of FX presets carry a combined id (`presetId:effectId`): store the effect's own id,
  // or a new one when two presets bring the same.
  const taken = new Set<string>();
  const effects = state.effects.map(({ effect, presetId }): EffectInstance => {
    let id: string = effect.id;
    if (presetId !== undefined) id = id.slice(presetId.length + 1);
    if (taken.has(id)) id = newId();
    taken.add(id);
    return { ...effect, id: id as EffectInstance['id'] };
  });

  return {
    byFixture,
    effects,
    label: `cue ${state.cueNumber} in cuelist ${list.number} "${list.name}"`,
  };
}
