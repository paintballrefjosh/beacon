import { z } from 'zod';
import { cuelistIdSchema, cueIdSchema, effectIdSchema } from '../ids.js';
import { fixtureValuesSchema } from './attribute-value.js';
import { ACTOR_KINDS } from '../commands/actor.js';
import { cueMacrosSchema } from './app.js';
import { nameSchema, normalizedSchema, timestampSchema } from './common.js';
import { effectInstanceSchema } from './effect.js';
import { cueExternalRefSchema, cuelistExternalRefSchema } from './external-ref.js';
import { cuelistTimecodeSchema } from './timecode.js';

// ---------------------------------------------------------------------------
// Cue numbers
// ---------------------------------------------------------------------------

/**
 * A cue number is a positive decimal string with at most 2 decimal places and no leading
 * zeros: "1", "1.5", "10.25", "0.5". It is a string (not a number) so "1.50" vs "1.5" and
 * display round-trip exactly; order it with {@link compareCueNumbers}.
 */
export const CUE_NUMBER_PATTERN = /^(0|[1-9]\d{0,5})(\.\d{1,2})?$/;

export const cueNumberSchema = z
  .string()
  .regex(CUE_NUMBER_PATTERN, 'cue number must be a positive number with at most 2 decimal places')
  .refine((s) => cueNumberToHundredths(s) > 0, { message: 'cue number must be greater than 0' });
export type CueNumber = z.infer<typeof cueNumberSchema>;

/** The cue number as an integer count of hundredths ("1.5" -> 150). Invalid input -> NaN. */
export function cueNumberToHundredths(n: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(n);
  if (!match) return Number.NaN;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}

/**
 * Numeric comparator for cue numbers: "1" < "1.5" < "2" < "10". Equal numbers ("1.5" and
 * "1.50") compare as 0. Invalid strings sort after valid ones (lexicographically among
 * themselves) so a comparator never throws.
 */
export function compareCueNumbers(a: string, b: string): number {
  const x = cueNumberToHundredths(a);
  const y = cueNumberToHundredths(b);
  const xBad = Number.isNaN(x);
  const yBad = Number.isNaN(y);
  if (xBad || yBad) {
    if (xBad && yBad) return a < b ? -1 : a > b ? 1 : 0;
    return xBad ? 1 : -1;
  }
  return x - y;
}

/** Canonical text for a valid cue number: "1.50" -> "1.5", "2.00" -> "2". */
export function normalizeCueNumber(n: string): string {
  const h = cueNumberToHundredths(n);
  if (Number.isNaN(h)) return n;
  const whole = Math.floor(h / 100);
  const frac = h % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

// ---------------------------------------------------------------------------
// Cue timing / trigger / link
// ---------------------------------------------------------------------------

export const CUE_CURVES = ['linear', 'ease', 'snap'] as const;

export const secondsSchema = z.number().min(0).max(3600);

/** Old split-timing field names (before the single fade time). Sending one is an error. */
export const LEGACY_TIMING_FIELDS = [
  'fadeInSec',
  'fadeOutSec',
  'delayInSec',
  'delayOutSec',
  'byCategory',
] as const;

/**
 * zod `error` hook for strict objects that take cue timing: when the old split-timing fields are
 * sent, say so and point at `fadeSec`. Other unknown keys keep zod's own message.
 */
export function timingStrictError(issue: {
  code?: string;
  keys?: readonly string[];
}): string | undefined {
  if (issue.code !== 'unrecognized_keys' || !issue.keys) return undefined;
  const legacy = issue.keys.filter((k) => (LEGACY_TIMING_FIELDS as readonly string[]).includes(k));
  if (legacy.length === 0) return undefined;
  return (
    `Cue timing is a single "fadeSec" now (seconds; every parameter fades over it, no delays). ` +
    `${legacy.map((k) => `"${k}"`).join(', ')} no longer exist: send "fadeSec" instead.`
  );
}

/**
 * How a cue fades in (SPEC §4.7): one `fadeSec` for everything. Intensity rising, intensity
 * falling and every other (LTP) parameter all cross-fade over it, with no delays.
 */
export const cueTimingSchema = z.strictObject(
  {
    fadeSec: secondsSchema.default(2),
    curve: z.enum(CUE_CURVES).optional(),
  },
  { error: timingStrictError },
);
export type CueTiming = z.infer<typeof cueTimingSchema>;

export const cueTriggerSchema = z.discriminatedUnion('kind', [
  /** Manual GO. */
  z.object({ kind: z.literal('go') }),
  /** Fires `waitSec` after the previous cue completes. */
  z.object({ kind: z.literal('follow'), waitSec: secondsSchema }),
  /** Fires `waitSec` after the previous cue starts. */
  z.object({ kind: z.literal('wait'), waitSec: secondsSchema }),
  /**
   * Fires when the cuelist's timecode source reaches `frame` (`HH:MM:SS:FF`, `;` before FF for
   * drop-frame), see `Cuelist.timecode`. Always manually GO-able too.
   */
  z.object({ kind: z.literal('timecode'), frame: z.string().min(1).max(32) }),
]);
export type CueTrigger = z.infer<typeof cueTriggerSchema>;

export const cueLinkSchema = z.object({
  cueId: cueIdSchema,
  loopCount: z.number().int().min(1).optional(),
});
export type CueLink = z.infer<typeof cueLinkSchema>;

export const cueModeSchema = z.enum(['blocked', 'tracking']);

/** A cue's own data, without its review state (what `review.previous` holds). */
export const cueBaseSchema = z.object({
  id: cueIdSchema,
  number: cueNumberSchema,
  name: z.string().trim().max(200).default(''),
  notes: z.string().max(5000).optional(),
  mode: cueModeSchema.default('blocked'),
  values: fixtureValuesSchema.default({}),
  effects: z.array(effectInstanceSchema).default([]),
  /**
   * Effect ids (of earlier cues' effects) that this cue stops. Only a **tracking** cue uses it: it
   * inherits the previous cue's effects except these; a blocked cue ignores it (it only runs its
   * own effects anyway).
   */
  stopEffects: z.array(effectIdSchema).max(200).optional(),
  timing: cueTimingSchema.default({ fadeSec: 2 }),
  trigger: cueTriggerSchema.default({ kind: 'go' }),
  link: cueLinkSchema.optional(),
  /** Move-in-black (SPEC §5.3). */
  markEnabled: z.boolean().default(true),
  /**
   * Firing this cue starts its effects again from their beginning, also those already running
   * (SPEC §6). Absent = false.
   */
  restartEffects: z.boolean().optional(),
  /** Macros of connected apps that run when this cue starts (SPEC §12.2). */
  macros: cueMacrosSchema.optional(),
  /** The outside item this cue was made from (Planning Center plan item), if any. */
  externalRef: cueExternalRefSchema.optional(),
});
export type CueWithoutReview = z.infer<typeof cueBaseSchema>;

/** A cue as stored without its review state: the cue plus the cuelist it belongs to. */
export const cueRecordBaseSchema = cueBaseSchema.extend({ cuelistId: cuelistIdSchema });
export type CueRecordWithoutReview = z.infer<typeof cueRecordBaseSchema>;

export const REVIEW_STATUSES = ['pending', 'approved'] as const;

/**
 * Review state of a cue (SPEC §11, M5). An AI client (`via: 'mcp'`) that creates or changes a
 * cue leaves it `pending`: it still plays normally, but a human is asked to look at it. Approving
 * removes `review`; rejecting restores `previous` (or deletes the cue when it is new).
 *
 * - `by` / `at`: who made the first pending change and when;
 * - `previous`: the cue as it was before the first pending change (`null` for a new cue). Later
 *   AI edits keep the original `previous`.
 */
export const cueReviewSchema = z.object({
  status: z.enum(REVIEW_STATUSES),
  by: z.object({
    kind: z.enum(ACTOR_KINDS),
    id: z.string().min(1),
    displayName: z.string().min(1),
  }),
  at: timestampSchema,
  previous: cueRecordBaseSchema.nullable(),
});
export type CueReview = z.infer<typeof cueReviewSchema>;

export const cueSchema = cueBaseSchema.extend({
  /** Present while an AI-made change waits for a human's approval; absent = no review needed. */
  review: cueReviewSchema.optional(),
});
export type Cue = z.infer<typeof cueSchema>;

// ---------------------------------------------------------------------------
// Cuelist
// ---------------------------------------------------------------------------

/** A cue as stored: the cue plus the cuelist it belongs to (cues live in their own table). */
export const cueRecordSchema = cueSchema.extend({ cuelistId: cuelistIdSchema });
export type CueRecord = z.infer<typeof cueRecordSchema>;

/** What Back does on a cuelist's first cue (the general setting has no `default`). */
export const BACK_FROM_FIRST = ['stay', 'release', 'last'] as const;
export const backFromFirstSchema = z.enum(BACK_FROM_FIRST);
/** A cuelist's own choice: `default` follows the general setting. */
export const backFromFirstChoiceSchema = z.enum(['default', ...BACK_FROM_FIRST]);
export type BackFromFirstChoice = z.infer<typeof backFromFirstChoiceSchema>;

export const EFFECT_SYNC = ['cuelist', 'tempo'] as const;
export const effectSyncSchema = z.enum(EFFECT_SYNC);
export type EffectSync = z.infer<typeof effectSyncSchema>;

/** The fields of a cuelist without its cues (what the `cuelists` table stores). */
export const cuelistRecordSchema = z.object({
  id: cuelistIdSchema,
  number: z.number().int().min(1),
  name: nameSchema,
  /** Higher wins (LTP). */
  priority: z.number().int().default(0),
  intensityMerge: z.enum(['HTP', 'LTP']).default('HTP'),
  unrecordedFixtures: z.enum(['release', 'hold']).default('release'),
  releaseTimeSec: secondsSchema.default(2),
  wrap: z.boolean().default(false),
  /** What Back does on the first cue: follow the general setting, or this list's own choice. */
  backFromFirst: backFromFirstChoiceSchema.default('default'),
  masterLevel: normalizedSchema.default(1),
  /**
   * Where the cuelist's effects count from (SPEC §6): `cuelist` = the GO that started the
   * cuelist; `tempo` = the shared tempo beat (tempo effects) and each effect's own start (others).
   */
  effectSync: effectSyncSchema.default('cuelist'),
  /** Run GO on this cuelist by itself each time a show has opened. */
  autoPlay: z.boolean().default(false),
  /** Also run a cue's macros when Back or going straight to it starts it, not only on GO. */
  macrosOnDirect: z.boolean().default(false),
  /** The outside plan this cuelist was imported from (Planning Center), if any. */
  externalRef: cuelistExternalRefSchema.optional(),
  /** Timecode-triggered cues: source, rate, offset and follow mode (M8). Absent = off. */
  timecode: cuelistTimecodeSchema.optional(),
});
export type CuelistRecord = z.infer<typeof cuelistRecordSchema>;

/** A cuelist with its cues, ordered by cue number (what the API returns). */
export const cuelistWithCuesSchema = cuelistRecordSchema.extend({
  cues: z.array(cueRecordSchema),
});
export type CuelistWithCues = z.infer<typeof cuelistWithCuesSchema>;

export const cuelistSchema = cuelistRecordSchema
  .extend({
    /** Ordered by cue number. */
    cues: z.array(cueSchema).default([]),
  })
  .superRefine((list, ctx) => {
    const ids = new Set<string>();
    const numbers = new Set<number>();
    list.cues.forEach((cue, i) => {
      if (ids.has(cue.id)) {
        ctx.addIssue({ code: 'custom', path: ['cues', i, 'id'], message: 'duplicate cue id' });
      }
      ids.add(cue.id);
      const n = cueNumberToHundredths(cue.number);
      if (numbers.has(n)) {
        ctx.addIssue({
          code: 'custom',
          path: ['cues', i, 'number'],
          message: `duplicate cue number ${cue.number}`,
        });
      }
      numbers.add(n);
    });
  });
export type Cuelist = z.infer<typeof cuelistSchema>;
