import { z } from 'zod';

/** The frame rates Beacon understands: 29.97 is NTSC drop-frame (30000/1001 fps). */
export const TIMECODE_RATES = [24, 25, 29.97, 30] as const;
export const timecodeRateSchema = z.union([
  z.literal(24),
  z.literal(25),
  z.literal(29.97),
  z.literal(30),
]);
export type TimecodeRate = z.infer<typeof timecodeRateSchema>;

/** Syntax only (no rate): `HH:MM:SS:FF`, `;` or `:` before the frames. */
export const TIMECODE_PATTERN = /^(\d{1,2}):(\d{2}):(\d{2})([:;])(\d{2})$/;

// ---------------------------------------------------------------------------
// Cuelist timecode settings
// ---------------------------------------------------------------------------

/** The id of the built-in generator source (`timecode.internal.*`). */
export const INTERNAL_TIMECODE_SOURCE = 'internal';

export const TIMECODE_FOLLOW_MODES = ['chase', 'trigger'] as const;
export const timecodeFollowModeSchema = z.enum(TIMECODE_FOLLOW_MODES);
export type TimecodeFollowMode = z.infer<typeof timecodeFollowModeSchema>;

/** Largest absolute offset: 24 hours of frames at 30 fps. */
export const MAX_TIMECODE_OFFSET_FRAMES = 30 * 86400;

/**
 * A cuelist's timecode settings (`cuelist.update { timecode }`). Cues with
 * `trigger: { kind: 'timecode', frame }` fire from the source's timecode while `enabled`.
 *
 * - `source`: a timecode source id: a MIDI surface id with `mtcIn: true`, or `'internal'`.
 * - `rate`: the rate the cues' `frame` strings are written in. Omitted = the source's rate.
 * - `offsetFrames`: added to the incoming timecode (in cuelist frames) before comparing:
 *   `effective = incoming + offsetFrames`. Use a negative offset when the source starts at
 *   01:00:00:00 and the cues are written from 00:00:00:00 (-108000 at 30 fps). Default 0.
 * - `followMode`: `chase` snaps to the last cue at or before the position after a locate, a
 *   start mid-show or a rewind (and fires cues crossed while playing); `trigger` only fires
 *   cues the timecode crosses while running forward.
 */
export const cuelistTimecodeSchema = z.object({
  enabled: z.boolean(),
  source: z.string().min(1).max(100),
  rate: timecodeRateSchema.optional(),
  offsetFrames: z
    .number()
    .int()
    .min(-MAX_TIMECODE_OFFSET_FRAMES)
    .max(MAX_TIMECODE_OFFSET_FRAMES)
    .optional(),
  followMode: timecodeFollowModeSchema.default('chase'),
});
export type CuelistTimecode = z.infer<typeof cuelistTimecodeSchema>;

// ---------------------------------------------------------------------------
// Timecode sources (GET /timecode, the `timecode` WebSocket topic)
// ---------------------------------------------------------------------------

export const TIMECODE_SOURCE_KINDS = ['mtc', 'internal'] as const;
export const TIMECODE_DIRECTIONS = ['forward', 'backward'] as const;

/**
 * The state of one timecode source: a MIDI surface with `mtcIn` (`kind: 'mtc'`, `id` = the
 * surface id) or the internal generator (`kind: 'internal'`, `id: 'internal'`).
 *
 * - `running`: timecode is advancing right now (MTC: quarter frames arrived in the last 100 ms);
 * - `timecode`: the position as a label (`HH:MM:SS:FF`, `;` for drop-frame), null until known;
 * - `frames`: the absolute frame count behind it (frames since 00:00:00:00 at `rate`);
 * - `rate`: the source's frame rate, null until known;
 * - `direction`: `backward` while MTC runs in reverse; null while unknown or stopped;
 * - `lastAt`: ISO time of the last timecode input from the source.
 */
export const timecodeSourceStatusSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(TIMECODE_SOURCE_KINDS),
  name: z.string(),
  running: z.boolean(),
  timecode: z.string().nullable(),
  frames: z.number().int().nullable(),
  rate: timecodeRateSchema.nullable(),
  direction: z.enum(TIMECODE_DIRECTIONS).nullable(),
  lastAt: z.string().nullable(),
});
export type TimecodeSourceStatus = z.infer<typeof timecodeSourceStatusSchema>;

/** Payload of a `timecode` topic event: the new status of one source. */
export const timecodeEventSchema = timecodeSourceStatusSchema;
export type TimecodeEvent = TimecodeSourceStatus;
