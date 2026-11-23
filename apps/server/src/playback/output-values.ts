import {
  BeaconError,
  attributeFamily,
  compileSlotValues,
  parseAttributeKey,
  resolveCueState,
} from '@beacon/core';
import type { AttributeValues, PresetFamily } from '@beacon/core';
import { openProgramReader } from '../commands/program-support.js';
import type { Services } from '../services.js';

/** Values are rounded to 5 decimals (finer than a 16-bit channel step, coarser than float noise). */
const round5 = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 1e5) / 1e5;

export interface OutputReadOptions {
  /** Fixtures to read; `null` reads every fixture of the show. */
  fixtureIds: ReadonlySet<string> | null;
  /** The value families to keep. */
  families: ReadonlySet<PresetFamily>;
}

/**
 * What the lights are doing now, per fixture and attribute (the values behind the DMX output):
 * the engine's merged slot values (cuelists, fades in progress, the Live layer, parked
 * values) as `raw` values keyed by attribute (`ColorAdd_R`, `Pan`, `ColorAdd_R.3`, ...).
 *
 * The engine publishes them after the masters, so intensity is un-scaled again here: a fixture
 * at 100% with the Grand Master at 50% reads 100%. The Grand Master and Blackout are divided
 * out of every intensity slot. Cuelist masters (submasters) are divided out of the intensity a
 * cuelist drives; a level held by the Live layer or by parking is not scaled by them and is
 * read from the layer itself. Only the family filter and the fixture filter decide what is
 * returned: every slot of a ticked family of a chosen fixture is a real value, so a fixture at
 * zero intensity is returned too.
 *
 * Throws CONFLICT when the output is not ready (no show, program still loading) or an
 * intensity cannot be recovered because the master that scales it is at 0 and no cue level is
 * known.
 */
export function readOutputValues(
  services: Services,
  options: OutputReadOptions,
): Record<string, AttributeValues> {
  const compiled = services.program.ensureFresh();
  if (!compiled?.showId) throw BeaconError.conflict('No show is open. Open a show first.');
  const snapshot = services.engine.getSlotValues();
  const slots = compiled.program.slots;
  if (
    !snapshot ||
    snapshot.programVersion !== compiled.version ||
    snapshot.values.length !== slots.length
  ) {
    throw BeaconError.conflict('The output is still starting. Try again in a moment.');
  }

  const playback = services.playback.snapshot();
  const scale = playback.blackout ? 0 : playback.grandMaster;
  const wantIntensity = options.families.has('Intensity');

  // What un-scaling an intensity needs, computed once and only when intensity is wanted.
  let layer: Map<string, number> | undefined;
  let parked: Map<string, number> | undefined;
  let cues: { master: number; slotValues: Record<string, number> }[] | undefined;
  const prepare = (): void => {
    if (layer) return;
    layer = services.programmer.layerValues(compiled);
    parked = new Map();
    const parkedSlots = compileSlotValues(compiled.parked, compiled.ctx);
    parkedSlots.slots.forEach((slot, k) => {
      const key = slots[slot]?.key;
      if (key !== undefined) parked?.set(key, parkedSlots.values[k] as number);
    });
    cues = [];
    const { program } = openProgramReader(services);
    for (const list of playback.cuelists) {
      if (!list.activeCueId) continue;
      const withCues = program.cuelistWithCues(list.cuelistId);
      const state = withCues
        ? resolveCueState(withCues, list.activeCueId, compiled.ctx)
        : undefined;
      if (state) cues.push({ master: list.master, slotValues: state.slotValues });
    }
  };

  /** The level of an intensity slot before the Grand Master, Blackout and cuelist masters. */
  const unmastered = (key: string, post: number): number | null => {
    prepare();
    const held = layer?.get(key) ?? parked?.get(key);
    if (held !== undefined) return held;
    // Driven by a cuelist: the one whose scaled level is closest to what is on stage.
    let best: { master: number; level: number } | undefined;
    let distance = Infinity;
    for (const cue of cues ?? []) {
      const level = cue.slotValues[key];
      if (level === undefined) continue;
      const d = Math.abs(level * cue.master * scale - post);
      if (d < distance || (d === distance && best && cue.master > best.master)) {
        distance = d;
        best = { master: cue.master, level };
      }
    }
    const divisor = scale * (best?.master ?? 1);
    if (divisor > 0) return post / divisor;
    return best ? best.level : null;
  };

  const out: Record<string, AttributeValues> = {};
  let unreadable = 0;
  const visit = (index: number): void => {
    const slot = slots[index];
    if (!slot) return;
    if (options.fixtureIds && !options.fixtureIds.has(slot.fixtureId)) return;
    if (!options.families.has(attributeFamily(parseAttributeKey(slot.attribute).attribute))) return;
    let value = snapshot.values[index] as number;
    if (slot.intensity) {
      const level = unmastered(slot.key, value);
      if (level === null) {
        unreadable++;
        return;
      }
      value = level;
    }
    (out[slot.fixtureId] ??= {})[slot.attribute] = { kind: 'raw', value: round5(value) };
  };
  if (options.fixtureIds) {
    for (const fixtureId of options.fixtureIds) {
      for (const index of compiled.ctx.index.fixtureSlots(fixtureId)) visit(index);
    }
  } else {
    for (let i = 0; i < slots.length; i++) visit(i);
  }
  if (wantIntensity && unreadable > 0) {
    throw BeaconError.conflict(
      'The Grand Master or a cuelist master is at 0, so the intensity cannot be read. ' +
        'Raise it, or leave Intensity out.',
    );
  }
  return out;
}
