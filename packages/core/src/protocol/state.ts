import { z } from 'zod';
import { cuelistIdSchema, cueIdSchema, fixtureIdSchema, presetIdSchema } from '../ids.js';
import { attributeKeySchema } from '../attributes.js';
import { serializedProgramEffectSchema } from '../program/serialize.js';
import { attributeValueSchema, fixtureValuesSchema } from '../schemas/attribute-value.js';
import { normalizedSchema } from '../schemas/common.js';
import { effectInstanceSchema } from '../schemas/effect.js';

/**
 * Wire shapes of the live state APIs (SPEC §5.4, §9.4): the programmer buffer, the playback
 * state of cuelists, the compiler diagnostics and the per-fixture visual summaries.
 */

// ---- programmer -------------------------------------------------------------------------

export const PROGRAMMER_MODES = ['live', 'blind'] as const;
export const programmerModeSchema = z.enum(PROGRAMMER_MODES);
export type ProgrammerMode = z.infer<typeof programmerModeSchema>;

/** What a blind programmer edits (`programmer.commitBlind` writes into it). */
export const blindTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cue'), cuelistId: cuelistIdSchema, cueId: cueIdSchema }),
  z.object({ kind: z.literal('preset'), presetId: presetIdSchema }),
]);
export type BlindTarget = z.infer<typeof blindTargetSchema>;

/**
 * One actor's programmer buffer (`GET /programmer`, WS topic `programmer`). `values` holds what
 * the actor has programmed (raw/capability/color values and preset references). `stepping` is
 * set while `selection.next`/`selection.prev` is stepping through a selection: the selection
 * is then the single current fixture. `effects` are the effects the actor has programmed (see
 * `programmer.setEffect`); they run on the output only in live mode.
 */
export const programmerBufferSchema = z.object({
  selection: z.array(fixtureIdSchema),
  stepping: z.object({ index: z.number().int().min(0), total: z.number().int().min(1) }).nullable(),
  values: fixtureValuesSchema,
  effects: z.array(effectInstanceSchema).default([]),
  mode: programmerModeSchema,
  target: blindTargetSchema.nullable(),
  highlight: z.boolean(),
});
export type ProgrammerBuffer = z.infer<typeof programmerBufferSchema>;

/**
 * `GET /programmer`: the buffer plus `programEffects`, the effects the programmer layer is
 * running on the output right now (the merge of every live buffer, compiled against the running
 * program; see `SerializedProgramEffect`).
 */
export const programmerStateSchema = programmerBufferSchema.extend({
  programEffects: z.array(serializedProgramEffectSchema),
});
export type ProgrammerState = z.infer<typeof programmerStateSchema>;

/** The `relative` value of `programmer.setAttribute`: add `delta` to the current raw value. */
export const relativeValueSchema = z.object({
  kind: z.literal('relative'),
  delta: z.number().min(-1).max(1),
});

/** Payload of a `programmer` WS event: the caller's own buffer. */
export const programmerEventSchema = programmerBufferSchema;

// ---- playback ---------------------------------------------------------------------------

/** Runtime state of one cuelist with cue numbers and names resolved. */
export const cuelistPlaybackStateSchema = z.object({
  cuelistId: cuelistIdSchema,
  number: z.number().int(),
  name: z.string(),
  activeCueId: cueIdSchema.nullable(),
  activeCueNumber: z.string().nullable(),
  activeCueName: z.string().nullable(),
  nextCueId: cueIdSchema.nullable(),
  nextCueNumber: z.string().nullable(),
  /** 0..1 progress of the running transition (1 when complete). */
  progress: normalizedSchema,
  /** Seconds until a follow/wait fires, or null. */
  pendingTriggerSec: z.number().min(0).nullable(),
  master: normalizedSchema,
  releasing: z.boolean(),
  /** Fades and follow/wait timers are frozen (Pause). */
  paused: z.boolean().default(false),
  /**
   * The cue visually fading out: the cue a Back just left, or the cue being released (the GUI
   * recedes its fill from `leavingFrom` to 0 over `progress`). Null when there is none.
   */
  leavingCueId: cueIdSchema.nullable().default(null),
  /** How full (0..1) the leaving cue's fill was when it started to leave. */
  leavingFrom: normalizedSchema.default(1),
});
export type CuelistPlaybackState = z.infer<typeof cuelistPlaybackStateSchema>;

/**
 * The global tempo (SPEC §6): `bpm` and the position inside the current beat (0 on the beat,
 * 0..1) as the engine last reported it (at most 10 Hz).
 */
export const tempoStateSchema = z.object({
  bpm: z.number().min(1).max(999),
  beatPhase: z.number().min(0).max(1),
});
export type TempoState = z.infer<typeof tempoStateSchema>;

/** `GET /playback`. */
export const playbackStateSchema = z.object({
  programVersion: z.number().int().min(0),
  grandMaster: normalizedSchema,
  blackout: z.boolean(),
  tempo: tempoStateSchema,
  cuelists: z.array(cuelistPlaybackStateSchema),
});
export type PlaybackState = z.infer<typeof playbackStateSchema>;

// ---- compiler diagnostics ---------------------------------------------------------------

export const diagnosticSchema = z.object({
  level: z.enum(['warning', 'error']),
  message: z.string(),
  ref: z
    .object({
      cuelistId: z.string().optional(),
      cueId: z.string().optional(),
      fixtureId: z.string().optional(),
      presetId: z.string().optional(),
    })
    .optional(),
});

/** `GET /program/diagnostics`. */
export const programDiagnosticsSchema = z.object({
  showId: z.string().nullable(),
  /** Version of the program running in the engine. */
  version: z.number().int().min(0),
  compiledAt: z.string().nullable(),
  compileMs: z.number().min(0),
  slotCount: z.number().int().min(0),
  cuelistCount: z.number().int().min(0),
  /** Set when the last compile attempt failed (the previous program keeps running). */
  error: z.string().nullable(),
  diagnostics: z.array(diagnosticSchema),
});
export type ProgramDiagnostics = z.infer<typeof programDiagnosticsSchema>;

// ---- visual state -----------------------------------------------------------------------

/**
 * Per-fixture summary for visualizers (2D plan, later 3D). `color` is the approximate color
 * the fixture emits at full intensity, sRGB-encoded 0..1; multiply by `intensity` to render.
 * `pan` / `tilt` are normalized 0..1 and only present on fixtures that have them.
 */
export const fixtureVisualSchema = z.object({
  fixtureId: fixtureIdSchema,
  intensity: normalizedSchema,
  color: z.object({ r: normalizedSchema, g: normalizedSchema, b: normalizedSchema }),
  pan: normalizedSchema.optional(),
  tilt: normalizedSchema.optional(),
  /**
   * Beam fields, derived from the fixture's Zoom / Shutter / Gobo / Prism / Iris channels
   * (`fixtureVisualState`); every one is omitted at its default, so a plain dimmer carries
   * none. `zoom`: 0 = narrowest .. 1 = widest of the profile's beam angle range.
   */
  zoom: normalizedSchema.optional(),
  /** Strobe rate in Hz; absent while the shutter does not strobe. */
  strobeHz: z.number().min(0).optional(),
  /** Absent unless the shutter is closed (no light leaves the fixture). */
  shutterClosed: z.boolean().optional(),
  /**
   * The selected (non-open) gobo wheel slot: `wheelId` / `slotIndex` index the profile's
   * `wheels` (the slot's `image` and name). `rotationDeg` is the indexed gobo rotation,
   * `spinHz` a continuous one (signed).
   */
  gobo: z
    .object({
      wheelId: z.string(),
      slotIndex: z.number().int().min(0),
      rotationDeg: z.number().optional(),
      spinHz: z.number().optional(),
    })
    .optional(),
  /** A prism is in the beam. */
  prism: z.boolean().optional(),
  /** Iris closed fraction 0..1 (absent while open or unknown). */
  iris: normalizedSchema.optional(),
});

/**
 * Payload of a `state:fixtures` WS event (at most ~30 Hz, only while subscribed). `full`
 * events carry every fixture; the others only the fixtures that changed since the previous
 * event to this client. A full event is also sent on subscribe, when the program changes and
 * periodically.
 */
export const fixtureStateEventSchema = z.object({
  programVersion: z.number().int().min(0),
  full: z.boolean(),
  fixtures: z.array(fixtureVisualSchema),
});
export type FixtureStateEvent = z.infer<typeof fixtureStateEventSchema>;

// ---- cue state / preview ----------------------------------------------------------------

/** Where a value in a resolved look comes from. `programmer` only appears in previews. */
export const lookSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('recorded') }),
  z.object({ kind: z.literal('tracked'), cueId: cueIdSchema, cueNumber: z.string() }),
  z.object({ kind: z.literal('programmer') }),
]);

/**
 * An effect running in a cue or preview, with where it comes from: `recorded` in this cue,
 * `tracked` from an earlier cue, or `programmer`. `presetId` is set for effects that come from
 * an FX preset the look references (their id is `presetId:effectId`).
 */
export const lookEffectSchema = z.object({
  effect: effectInstanceSchema,
  source: lookSourceSchema,
  presetId: z.string().optional(),
});
export type LookEffect = z.infer<typeof lookEffectSchema>;

export const lookEntrySchema = z.object({ value: attributeValueSchema, source: lookSourceSchema });

/** Fixture id -> attribute key -> resolved entry. */
export const lookSchema = z.record(fixtureIdSchema, z.record(attributeKeySchema, lookEntrySchema));

export const PREVIEW_MERGE_MODES = ['none', 'live'] as const;
export const previewMergeSchema = z.enum(PREVIEW_MERGE_MODES);

/**
 * `GET /cuelists/{id}/cues/{cueId}/state` and `GET /preview/programmer` (SPEC §5.4).
 *
 * - `look`: every attribute the cue sets (blocked: its own values; tracking: carried values
 *   too) with its source: `recorded` here, `tracked` from cue N (or, in a programmer preview,
 *   `programmer`).
 * - `released`: fixtures the cuelist controls elsewhere that this cue releases. `held`:
 *   fixtures that keep their previous value (`unrecordedFixtures: 'hold'`).
 * - `slotValues` / `heldSlotValues`: the resolved normalized value per slot key
 *   (`${fixtureId}/${attribute}`).
 * - `fixtures`: visual summary of every fixture of the rig for this look. With `merged:
 *   'live'` the look is laid over what is live now (approximate: cue values over the current
 *   slot values); otherwise unset slots show their defaults.
 */
export const statePreviewSchema = z.object({
  programVersion: z.number().int().min(0),
  merged: previewMergeSchema,
  cuelistId: cuelistIdSchema.nullable(),
  cueId: cueIdSchema.nullable(),
  cueNumber: z.string().nullable(),
  cueIndex: z.number().int().nullable(),
  look: lookSchema,
  /** Effects running in this look (SPEC §6), FX preset effects first. */
  effects: z.array(lookEffectSchema).default([]),
  /**
   * `effects` compiled for the show's slot layout, in JSON form: evaluate them with `fx-eval`
   * (`deserializeProgramEffect` maps them to your own slot layout by `slotKeys`).
   */
  programEffects: z.array(serializedProgramEffectSchema).default([]),
  released: z.array(fixtureIdSchema),
  held: lookSchema,
  slotValues: z.record(z.string(), z.number()),
  heldSlotValues: z.record(z.string(), z.number()),
  fixtures: z.array(fixtureVisualSchema),
  diagnostics: z.array(diagnosticSchema),
});
export type StatePreview = z.infer<typeof statePreviewSchema>;
