import { z } from 'zod';
import type { ProgramEffect, ProgramWaveformId } from './types.js';

/**
 * JSON form of a compiled {@link ProgramEffect}, for the API (cue state, programmer preview).
 *
 * Typed arrays become plain number arrays. A compiled effect addresses slots by index into the
 * server's slot layout, which a client cannot see, so each entry also carries its **slot key**
 * (`${fixtureId}/${attribute}`, see `ProgramSlot.key`): `slotKeys[k]` is the key of
 * `slots[k]`. A client with its own layout calls {@link deserializeProgramEffect} with a
 * key-to-index lookup and gets an effect it can evaluate with `applyEffect` (`fx-eval`).
 */
const rateSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('hz'), hz: z.number() }),
  z.object({ mode: z.literal('tempo'), multiplier: z.number() }),
]);

export const serializedProgramEffectSchema = z.object({
  id: z.string(),
  kind: z.enum(['waveform', 'shape', 'chase']),
  waveform: z.number().int().min(0).max(7),
  shape: z.number().int().min(0).max(4),
  rate: rateSchema,
  size: z.number(),
  offset: z.number(),
  mode: z.enum(['relative', 'absolute']),
  duty: z.number(),
  fadeInSec: z.number(),
  fadeOutSec: z.number(),
  /** Slot indexes in the server's slot layout (see `slotKeys` for a layout-independent form). */
  slots: z.array(z.number().int()),
  /** The slot key of every entry in `slots`. */
  slotKeys: z.array(z.string()),
  phases: z.array(z.number()),
  /** Overlap: the part of the cycle one turn lasts, and who waits at the low end (see `ProgramEffect`). */
  window: z.number().optional(),
  waitLow: z.array(z.number().int()).optional(),
  roles: z.array(z.number().int()),
  steps: z.number().int().min(0),
  /** Row-major `stepValues[entry * steps + step]` (empty unless `kind` is `chase`). */
  stepValues: z.array(z.number()),
  stepFade: z.number(),
});
export type SerializedProgramEffect = z.infer<typeof serializedProgramEffectSchema>;

/** Convert a compiled effect to its JSON form; `slots` is the program's slot list (for the keys). */
export function serializeProgramEffect(
  effect: ProgramEffect,
  slots: ReadonlyArray<{ readonly key: string }>,
): SerializedProgramEffect {
  return {
    id: effect.id,
    kind: effect.kind,
    waveform: effect.waveform,
    shape: effect.shape,
    rate: { ...effect.rate },
    size: effect.size,
    offset: effect.offset,
    mode: effect.mode,
    duty: effect.duty,
    fadeInSec: effect.fadeInSec,
    fadeOutSec: effect.fadeOutSec,
    slots: Array.from(effect.slots),
    slotKeys: Array.from(effect.slots, (slot) => slots[slot]?.key ?? ''),
    phases: Array.from(effect.phases),
    ...(effect.window !== undefined ? { window: effect.window } : {}),
    ...(effect.waitLow ? { waitLow: Array.from(effect.waitLow) } : {}),
    roles: Array.from(effect.roles),
    steps: effect.steps,
    stepValues: Array.from(effect.stepValues),
    stepFade: effect.stepFade,
  };
}

/**
 * Rebuild a {@link ProgramEffect} from its JSON form against another slot layout.
 * `indexOfKey` maps a slot key to a slot index (`-1` when the layout has no such slot); entries
 * whose key is unknown are dropped (phases, roles and chase step values with them).
 */
export function deserializeProgramEffect(
  data: SerializedProgramEffect,
  indexOfKey: (key: string) => number,
): ProgramEffect {
  const keep: number[] = [];
  const slots: number[] = [];
  data.slotKeys.forEach((key, entry) => {
    const index = indexOfKey(key);
    if (index >= 0) {
      keep.push(entry);
      slots.push(index);
    }
  });
  const steps = data.steps;
  const stepValues = new Float32Array(keep.length * steps);
  keep.forEach((entry, k) => {
    for (let step = 0; step < steps; step++) {
      stepValues[k * steps + step] = data.stepValues[entry * steps + step] ?? 0;
    }
  });
  return {
    id: data.id,
    kind: data.kind,
    waveform: data.waveform as ProgramWaveformId,
    shape: data.shape as ProgramEffect['shape'],
    rate: { ...data.rate },
    size: data.size,
    offset: data.offset,
    mode: data.mode,
    duty: data.duty,
    fadeInSec: data.fadeInSec,
    fadeOutSec: data.fadeOutSec,
    slots: Int32Array.from(slots),
    phases: Float32Array.from(keep, (entry) => data.phases[entry] ?? 0),
    ...(data.window !== undefined ? { window: data.window } : {}),
    ...(data.waitLow
      ? { waitLow: Uint8Array.from(keep, (entry) => data.waitLow?.[entry] ?? 0) }
      : {}),
    roles: Uint8Array.from(keep, (entry) => data.roles[entry] ?? 0),
    steps,
    stepValues: steps > 0 ? stepValues : new Float32Array(0),
    stepFade: data.stepFade,
  };
}
