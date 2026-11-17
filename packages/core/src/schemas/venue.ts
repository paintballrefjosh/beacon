import { z } from 'zod';
import {
  cuelistIdSchema,
  cueIdSchema,
  showIdSchema,
  snapshotIdSchema,
  venueIdSchema,
} from '../ids.js';
import { nameSchema, timestampSchema } from './common.js';

/** Which cuelist/cue counts as the venue's "house look" (SPEC §4.1, §10.3). */
export const houseLookTargetSchema = z.object({
  cuelistId: cuelistIdSchema,
  /** Omitted = the cuelist's first cue. */
  cueId: cueIdSchema.optional(),
});
export type HouseLookTarget = z.infer<typeof houseLookTargetSchema>;

export const venueSettingsSchema = z.object({
  /** Create the default "House Lights" preset and "House" cuelist for new venues. */
  createHouseLook: z.boolean().default(true),
  /** The cuelist/cue the Operator's "Restore House Look" action fires. */
  houseLook: houseLookTargetSchema.nullable().default(null),
});
export type VenueSettings = z.infer<typeof venueSettingsSchema>;

/** The 2D plan backdrop (SPEC §4.1). */
export const venuePlanSchema = z.object({
  /** Reference to the stored background image asset. */
  backgroundImage: z.string().optional(),
  /** Real-world width of the plan in meters. */
  widthM: z.number().positive().default(20),
  /** Real-world depth of the plan in meters. */
  depthM: z.number().positive().default(12),
});

/**
 * Venue metadata. Rig contents (fixtures, groups, venue presets) are separate entities that
 * live in the venue's own database.
 */
export const venueSchema = z.object({
  id: venueIdSchema,
  name: nameSchema,
  notes: z.string().max(5000).optional(),
  settings: venueSettingsSchema.default({ createHouseLook: true, houseLook: null }),
  plan: venuePlanSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Venue = z.infer<typeof venueSchema>;

export const showSettingsSchema = z.object({
  /** Global tempo in BPM. */
  tempoBpm: z.number().min(20).max(300).default(120),
});
export type ShowSettings = z.infer<typeof showSettingsSchema>;

/** Show metadata. A show references exactly one venue. */
export const showSchema = z.object({
  id: showIdSchema,
  name: nameSchema,
  description: z.string().max(5000).optional(),
  venueId: venueIdSchema,
  settings: showSettingsSchema.default({ tempoBpm: 120 }),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Show = z.infer<typeof showSchema>;

export const SNAPSHOT_KINDS = ['manual', 'auto'] as const;

export const snapshotSchema = z.object({
  id: snapshotIdSchema,
  showId: showIdSchema,
  name: nameSchema,
  kind: z.enum(SNAPSHOT_KINDS),
  createdAt: timestampSchema,
});
export type Snapshot = z.infer<typeof snapshotSchema>;
