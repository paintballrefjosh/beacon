import { z } from 'zod';
import { cuelistIdSchema, cueIdSchema } from '../ids.js';
import { nameSchema, timestampSchema } from './common.js';
import { cueModeSchema, secondsSchema } from './cuelist.js';
import { pcoIdSchema, pcoMappingOptionsSchema } from './external-ref.js';

// Planning Center Services (PCO) integration: connection status, the normalized read model of
// service types / plans / plan items, and the shapes of `pco.importPlan` / `pco.syncPlan`.
// (SPEC §12.2, M8.) Authentication is a Personal Access Token (Application ID + Secret); OAuth is
// future work.

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

/** The Application ID of a Personal Access Token. */
export const pcoAppIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._-]+$/, 'expected the Application ID of a Planning Center token');

/** The Secret of a Personal Access Token. Never returned by any API. */
export const pcoSecretSchema = z.string().trim().min(1).max(500);

/** The outcome of the last connection test. */
export const pcoTestResultSchema = z.object({
  at: timestampSchema,
  ok: z.boolean(),
  /** A human sentence: "Connected to Grace Church" or why it failed. */
  message: z.string(),
  /** The Planning Center organization the token belongs to (when the test passed). */
  organization: z.string().nullable(),
});
export type PcoTestResult = z.infer<typeof pcoTestResultSchema>;

/** `GET /integrations/pco`: never contains the secret. */
export const pcoStatusSchema = z.object({
  configured: z.boolean(),
  /** The Application ID (not a secret). Null when not configured. */
  appId: z.string().nullable(),
  lastTest: pcoTestResultSchema.nullable(),
});
export type PcoStatus = z.infer<typeof pcoStatusSchema>;

// ---------------------------------------------------------------------------
// Read model
// ---------------------------------------------------------------------------

export const pcoServiceTypeSchema = z.object({
  id: pcoIdSchema,
  name: z.string(),
  /** e.g. "Weekly"; null when Planning Center has none. */
  frequency: z.string().nullable(),
});
export type PcoServiceType = z.infer<typeof pcoServiceTypeSchema>;

export const pcoPlanSummarySchema = z.object({
  id: pcoIdSchema,
  /** The plan title; empty when the plan has none (use `datesText`). */
  title: z.string(),
  seriesTitle: z.string().nullable(),
  /** ISO timestamp the plan sorts by (the service date); null for undated plans. */
  date: z.string().nullable(),
  /** Planning Center's own text, e.g. "November 24, 2026". */
  datesText: z.string().nullable(),
  itemsCount: z.number().int().min(0),
  /** Total planned length in seconds. */
  totalLengthSec: z.number().min(0),
});
export type PcoPlanSummary = z.infer<typeof pcoPlanSummarySchema>;

export const PCO_ITEM_TYPES = ['song', 'header', 'media', 'item'] as const;
export const PCO_SERVICE_POSITIONS = ['pre', 'during', 'post'] as const;

export const pcoPlanItemNoteSchema = z.object({
  /** The note category ("Lighting", "Audio", ...); empty when it has none. */
  category: z.string(),
  text: z.string(),
});
export type PcoPlanItemNote = z.infer<typeof pcoPlanItemNoteSchema>;

/** One plan item, normalized. `GET /integrations/pco/plans/{planId}/items`. */
export const pcoPlanItemSchema = z.object({
  id: pcoIdSchema,
  sequence: z.number().int(),
  title: z.string(),
  type: z.enum(PCO_ITEM_TYPES),
  /** Planned length in seconds (0 when unset). */
  length: z.number().min(0),
  description: z.string(),
  servicePosition: z.enum(PCO_SERVICE_POSITIONS),
  /** The key a song is played in, when Planning Center has one. */
  songKey: z.string().optional(),
  notes: z.array(pcoPlanItemNoteSchema),
});
export type PcoPlanItem = z.infer<typeof pcoPlanItemSchema>;

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

/** What `pco.importPlan` sets on every new cue besides name, notes, number and reference. */
export const pcoCueTemplateSchema = z.object({
  /** Default `blocked` (a complete look per cue, Beacon's default). */
  mode: cueModeSchema.default('blocked'),
  fadeInSec: secondsSchema.optional(),
  fadeOutSec: secondsSchema.optional(),
  delayInSec: secondsSchema.optional(),
  delayOutSec: secondsSchema.optional(),
});
export type PcoCueTemplate = z.infer<typeof pcoCueTemplateSchema>;

const cueNumberStep = z
  .number()
  .min(0.01)
  .max(999_999)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, {
    message: 'use at most 2 decimal places',
  });

export const pcoImportOptionsSchema = pcoMappingOptionsSchema.extend({
  /** Cue numbers `start`, `start + step`, ... (at most 2 decimal places). */
  numbering: z
    .object({
      start: cueNumberStep.default(1),
      step: cueNumberStep.default(1),
    })
    .prefault({}),
  cueTemplate: pcoCueTemplateSchema.optional(),
});
export type PcoImportOptions = z.infer<typeof pcoImportOptionsSchema>;

/** Where `pco.importPlan` puts the cues: an existing cuelist (appended) or a new one. */
export const pcoImportTargetSchema = z.union([
  z.object({ cuelistId: cuelistIdSchema }).strict(),
  z
    .object({
      newCuelist: z
        .object({
          name: nameSchema,
          /** Default: the lowest unused cuelist number. */
          number: z.number().int().min(1).max(999_999).optional(),
        })
        .strict(),
    })
    .strict(),
]);
export type PcoImportTarget = z.infer<typeof pcoImportTargetSchema>;

export const pcoImportInputSchema = z.object({
  serviceTypeId: pcoIdSchema,
  planId: pcoIdSchema,
  target: pcoImportTargetSchema,
  options: pcoImportOptionsSchema.prefault({}),
});

export const pcoImportedCueSchema = z.object({
  id: cueIdSchema,
  number: z.string(),
  name: z.string(),
  itemId: pcoIdSchema,
  type: z.enum(PCO_ITEM_TYPES),
});

export const pcoImportSummarySchema = z.object({
  cuelist: z.object({
    id: cuelistIdSchema,
    number: z.number().int(),
    name: z.string(),
    /** True when `target.newCuelist` made a new cuelist. */
    created: z.boolean(),
    /** False when an existing cuelist already belonged to another plan (it was not re-linked). */
    linked: z.boolean(),
  }),
  plan: z.object({ id: pcoIdSchema, title: z.string(), date: z.string().nullable() }),
  cues: z.array(pcoImportedCueSchema),
  counts: z.object({
    /** Cues created. */
    created: z.number().int(),
    /** Plan items in Planning Center. */
    items: z.number().int(),
    skippedHeaders: z.number().int(),
    skippedPrePost: z.number().int(),
  }),
});
export type PcoImportSummary = z.infer<typeof pcoImportSummarySchema>;

// ---------------------------------------------------------------------------
// Re-sync
// ---------------------------------------------------------------------------

export const pcoSyncInputSchema = z.object({
  cuelistId: cuelistIdSchema,
  /** Report what would change without changing anything. */
  dryRun: z.boolean().default(false),
  /** Override the mapping stored at import time (fields not given keep the stored value). */
  options: pcoMappingOptionsSchema.partial().optional(),
});

const fieldChangeSchema = z.object({ from: z.string(), to: z.string() });

export const pcoSyncDiffSchema = z.object({
  cuelistId: cuelistIdSchema,
  dryRun: z.boolean(),
  plan: z.object({ id: pcoIdSchema, title: z.string(), date: z.string().nullable() }),
  /** New plan items: a cue was (or would be) inserted between its neighbours. */
  added: z.array(
    z.object({
      itemId: pcoIdSchema,
      number: z.string(),
      name: z.string(),
      type: z.enum(PCO_ITEM_TYPES),
    }),
  ),
  /** Linked cues whose name and/or notes change. Numbers, values and timing never do. */
  updated: z.array(
    z.object({
      cueId: cueIdSchema,
      number: z.string(),
      name: fieldChangeSchema.optional(),
      notes: fieldChangeSchema.optional(),
    }),
  ),
  /**
   * Linked cues whose item is gone from the plan (or now filtered out). Empty cues are
   * `deleted`; cues with programming are `flagged` (their name gets the prefix "(removed) ").
   */
  removed: z.array(
    z.object({
      cueId: cueIdSchema,
      number: z.string(),
      name: z.string(),
      action: z.enum(['deleted', 'flagged']),
    }),
  ),
  /** New items that could not get a cue number (renumber the cuelist, then sync again). */
  skipped: z.array(z.object({ itemId: pcoIdSchema, title: z.string(), reason: z.string() })),
  /** Linked cues that already match the plan. */
  unchanged: z.number().int().min(0),
  /** True when anything changes (or changed). */
  changed: z.boolean(),
});
export type PcoSyncDiff = z.infer<typeof pcoSyncDiffSchema>;
