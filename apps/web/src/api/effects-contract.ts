import {
  cueUpdate,
  effectCreate,
  effectDelete,
  effectInstanceSchema,
  effectTemplateSchema,
  effectUpdate,
  playbackStateSchema,
  programmerBufferSchema,
  programmerClearEffects,
  programmerRemoveEffect,
  programmerSetEffect,
  serializedProgramEffectSchema,
  statePreviewSchema,
  tempoStateSchema,
} from '@beacon/core';
import type { ProgramEffect, SerializedProgramEffect, TempoState } from '@beacon/core';
import { z } from 'zod';

/**
 * The web's view of the effects contract (SPEC §6, M6). Schemas and commands come from
 * `@beacon/core`; this file only adds the client-side conveniences (lenient preview parsing,
 * library entries shaped for the UI, typed-array conversion).
 */

export { serializedProgramEffectSchema, tempoStateSchema };
export type { SerializedProgramEffect, TempoState };

/** The evaluator's input again: typed arrays from the wire's number arrays. */
export function toProgramEffect(wire: SerializedProgramEffect): ProgramEffect {
  return {
    id: wire.id,
    kind: wire.kind,
    waveform: wire.waveform as ProgramEffect['waveform'],
    shape: wire.shape as ProgramEffect['shape'],
    rate: wire.rate,
    size: wire.size,
    offset: wire.offset,
    mode: wire.mode,
    duty: wire.duty,
    fadeInSec: wire.fadeInSec,
    fadeOutSec: wire.fadeOutSec,
    slots: Int32Array.from(wire.slots),
    phases: Float32Array.from(wire.phases),
    ...(wire.window !== undefined ? { window: wire.window } : {}),
    ...(wire.waitLow ? { waitLow: Uint8Array.from(wire.waitLow) } : {}),
    roles: Uint8Array.from(wire.roles),
    steps: wire.steps,
    stepValues: Float32Array.from(wire.stepValues),
    stepFade: wire.stepFade,
  };
}

// ---- programmer, playback, cue state -------------------------------------------------------

/** `GET /programmer` and the `programmer` event (events may omit `programEffects`). */
export const programmerWithEffectsSchema = programmerBufferSchema.extend({
  programEffects: z.array(serializedProgramEffectSchema).default([]),
});
export type ProgrammerWithEffects = z.infer<typeof programmerWithEffectsSchema>;

export const playbackWithTempoSchema = playbackStateSchema;

const effectShape = effectInstanceSchema.shape;

/** An effect whose id may be a preset-effect id (`presetId:effectId`, not a uuid). */
export const looseEffectSchema = z.object({ ...effectShape, id: z.string() });

/** An effect running in a previewed look, with where it comes from (parsed leniently). */
export const previewEffectSchema = z.object({
  effect: looseEffectSchema,
  source: z
    .object({ kind: z.enum(['recorded', 'tracked', 'programmer']) })
    .passthrough()
    .optional(),
  presetId: z.string().optional(),
});

export const statePreviewWithEffectsSchema = statePreviewSchema.extend({
  effects: z.array(previewEffectSchema).default([]),
  programEffects: z.array(serializedProgramEffectSchema).default([]),
});
export type StatePreviewWithEffects = z.infer<typeof statePreviewWithEffectsSchema>;

/** The `stopEffects` a cue carries (absent on cues recorded before M6). */
export function stopEffectsOf(cue: object | null | undefined): string[] {
  const raw = (cue as { stopEffects?: unknown } | null | undefined)?.stopEffects;
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
}

// ---- the effect library ---------------------------------------------------------------------

/** One library entry as the UI uses it; the server sends the template itself (`EffectTemplate`). */
export const effectLibraryEntrySchema = effectTemplateSchema.transform((template) => ({
  id: template.id,
  name: template.name,
  effect: template,
}));
export type EffectLibraryEntry = z.infer<typeof effectLibraryEntrySchema>;

export const effectLibrarySchema = z.array(effectLibraryEntrySchema);

// ---- commands (from core) -------------------------------------------------------------------

export {
  programmerSetEffect,
  programmerRemoveEffect,
  programmerClearEffects,
  effectCreate,
  effectUpdate,
  effectDelete,
};
export const cueUpdateEffects = cueUpdate;
