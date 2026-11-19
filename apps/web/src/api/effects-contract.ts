import {
  defineCommand,
  effectInstanceSchema,
  playbackStateSchema,
  programmerBufferSchema,
  statePreviewSchema,
} from '@beacon/core';
import type { EffectInstance, ProgramEffect } from '@beacon/core';
import { z } from 'zod';

/**
 * Everything the web needs from the effects server contract (SPEC §6, M6) that `@beacon/core`
 * does not carry yet. It is deliberately ONE file: when core ships these schemas and command
 * definitions, replace the bodies below with re-exports and nothing else changes.
 *
 * What the server sends (and what this file parses):
 *  - `GET /programmer` and the `programmer` event: `effects` (the actor's programmer effects)
 *    and `programEffects` (the same, compiled);
 *  - `GET /playback` (and playback events): `tempo: { bpm, beatPhase }`;
 *  - cue state / programmer preview: `effects` with their source, and `programEffects`;
 *  - cues: `stopEffects` (ids of tracked effects this tracking cue stops);
 *  - the effect library: `GET/POST /effects`, `GET/PATCH/DELETE /effects/{id}`.
 */

// ---- compiled effects on the wire -----------------------------------------------------------

/** A {@link ProgramEffect} with its typed arrays as plain number arrays, plus the slot keys. */
export const serializedProgramEffectSchema = z.object({
  id: z.string(),
  kind: z.enum(['waveform', 'shape', 'chase']),
  waveform: z.number().int().min(0).max(7),
  shape: z.number().int().min(0).max(4),
  rate: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('hz'), hz: z.number() }),
    z.object({ mode: z.literal('tempo'), multiplier: z.number() }),
  ]),
  size: z.number(),
  offset: z.number(),
  mode: z.enum(['relative', 'absolute']),
  duty: z.number(),
  fadeInSec: z.number(),
  fadeOutSec: z.number(),
  slots: z.array(z.number()),
  phases: z.array(z.number()),
  roles: z.array(z.number()),
  steps: z.number().int().min(0),
  stepValues: z.array(z.number()),
  stepFade: z.number(),
  /** `${fixtureId}/${attrKey}` of every entry, parallel to `slots` / `phases`. */
  slotKeys: z.array(z.string()),
});
export type SerializedProgramEffect = z.infer<typeof serializedProgramEffectSchema>;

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
    roles: Uint8Array.from(wire.roles),
    steps: wire.steps,
    stepValues: Float32Array.from(wire.stepValues),
    stepFade: wire.stepFade,
  };
}

// ---- programmer, playback, cue state -------------------------------------------------------

export const programmerWithEffectsSchema = programmerBufferSchema.extend({
  effects: z.array(effectInstanceSchema).default([]),
  programEffects: z.array(serializedProgramEffectSchema).default([]),
});
export type ProgrammerWithEffects = z.infer<typeof programmerWithEffectsSchema>;

export const tempoStateSchema = z.object({
  bpm: z.number().min(1).max(999),
  /** Position inside the current beat, 0..1. */
  beatPhase: z.number().min(0).max(1),
});
export type TempoState = z.infer<typeof tempoStateSchema>;

export const playbackWithTempoSchema = playbackStateSchema.extend({
  tempo: tempoStateSchema.optional(),
});

const templateShape = effectInstanceSchema.shape;

/** An effect whose id may be a preset-effect id (`presetId:effectId`, not a uuid). */
export const looseEffectSchema = z.object({ ...templateShape, id: z.string() });

/** An effect running in a previewed look, with where it comes from. */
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

/**
 * A library effect: an {@link EffectInstance} without the requirement of targets (a template
 * is applied to whatever is selected). `id`, `name` and `targets` may be missing or empty.
 */
export const libraryEffectSchema = z.object({
  ...templateShape,
  id: templateShape.id.optional(),
  name: templateShape.name.optional(),
  targets: templateShape.targets.optional(),
});

/** One entry of `GET /effects`. */
export const effectLibraryEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  effect: libraryEffectSchema,
});
export type EffectLibraryEntry = z.infer<typeof effectLibraryEntrySchema>;

export const effectLibrarySchema = z.array(effectLibraryEntrySchema);

// ---- commands -------------------------------------------------------------------------------

const programmerFx = {
  category: 'programmer',
  permission: 'program.edit',
  undoable: false,
  liveOutput: true,
} as const;

/** Whatever the server answers (an empty answer counts as `{}`, so `undefined` means failure). */
const anyOutput = z.unknown().transform((value) => value ?? {});

export const programmerSetEffect = defineCommand({
  ...programmerFx,
  name: 'programmer.setEffect',
  idempotent: true,
  title: 'Set programmer effect',
  description:
    "Add an effect to the caller's programmer, or replace the one with the same id. Empty " +
    'targets mean the current selection.',
  input: z.object({ effect: z.custom<EffectInstance | Record<string, unknown>>() }),
  output: anyOutput,
});

export const programmerRemoveEffect = defineCommand({
  ...programmerFx,
  name: 'programmer.removeEffect',
  idempotent: true,
  title: 'Remove programmer effect',
  description: "Stop and remove one effect from the caller's programmer.",
  input: z.object({ effectId: z.string() }),
  output: anyOutput,
});

export const programmerClearEffects = defineCommand({
  ...programmerFx,
  name: 'programmer.clearEffects',
  idempotent: true,
  title: 'Clear programmer effects',
  description: "Remove every effect from the caller's programmer.",
  input: z.object({}),
  output: anyOutput,
});

const library = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

export const effectCreate = defineCommand({
  ...library,
  name: 'effect.create',
  title: 'Save effect',
  description: 'Save an effect in the effect library.',
  input: z.object({ effect: z.custom<Record<string, unknown>>(), name: z.string() }),
  output: effectLibraryEntrySchema,
});

export const effectUpdate = defineCommand({
  ...library,
  name: 'effect.update',
  idempotent: true,
  title: 'Update library effect',
  description: 'Change a library effect (rename it, or edit its settings).',
  input: z.object({
    effectId: z.string(),
    patch: z.custom<Record<string, unknown>>(),
  }),
  output: effectLibraryEntrySchema,
});

export const effectDelete = defineCommand({
  ...library,
  name: 'effect.delete',
  destructive: true,
  title: 'Delete library effect',
  description: 'Delete a library effect.',
  input: z.object({ effectId: z.string() }),
  output: anyOutput,
});

/** `cue.update` with the effect fields (core's definition does not know `stopEffects` yet). */
export const cueUpdateEffects = defineCommand({
  ...library,
  name: 'cue.update',
  idempotent: true,
  title: 'Update cue effects',
  description: "Change a cue's effects and the tracked effects it stops.",
  input: z.object({
    cueId: z.string(),
    effects: z.array(z.custom<EffectInstance>()).optional(),
    stopEffects: z.array(z.string()).optional(),
  }),
  output: anyOutput,
});

/** `preset.recordFromProgrammer` with `includeEffects` (core's definition may lack it). */
export const presetRecordWithEffects = defineCommand({
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  name: 'preset.recordFromProgrammer',
  title: 'Record preset',
  description: 'Record the programmer, optionally with its effects, into a preset.',
  input: z.object({}).passthrough(),
  output: z.object({ created: z.boolean(), preset: z.object({ name: z.string() }).passthrough() }),
});
