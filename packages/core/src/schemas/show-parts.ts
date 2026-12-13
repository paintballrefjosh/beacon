import { z } from 'zod';
import { cuelistIdSchema, groupIdSchema, presetIdSchema, showIdSchema } from '../ids.js';
import { nameSchema } from './common.js';

/** Where parts are taken from: another show on this server, or an uploaded show file. */
export const showPartsSourceSchema = z.union([
  z.strictObject({ showId: showIdSchema }),
  z.strictObject({ uploadId: z.uuid() }),
]);
export type ShowPartsSource = z.infer<typeof showPartsSourceSchema>;

/** `here`: the open show or its venue already has this very item (the same id). */
const partShape = { number: z.number().int().min(1), name: nameSchema, here: z.boolean() };

/** What another show holds that can be brought into the open one. */
export const showPartsSchema = z.object({
  source: showPartsSourceSchema,
  show: nameSchema,
  venue: nameSchema,
  /** The other show uses the venue of the open show, so groups and venue presets are shared. */
  sameVenue: z.boolean(),
  groups: z.array(z.object({ id: groupIdSchema, ...partShape })),
  presets: z.array(z.object({ id: presetIdSchema, ...partShape, category: nameSchema })),
  cuelists: z.array(
    z.object({ id: cuelistIdSchema, ...partShape, cueCount: z.number().int().min(0) }),
  ),
  /** The other show's lights, and the ones with no counterpart here (`101 "Wash 1"`). */
  fixtures: z.object({ total: z.number().int().min(0), missing: z.array(z.string()) }),
});
export type ShowParts = z.infer<typeof showPartsSchema>;

/** What an import of parts added. */
export const showPartsResultSchema = z.object({
  groups: z.array(groupIdSchema),
  presets: z.array(presetIdSchema),
  cuelists: z.array(cuelistIdSchema),
  cues: z.number().int().min(0),
  /** How many of the groups and presets came along because something picked uses them. */
  alongside: z.number().int().min(0),
  /** Lights without a counterpart here whose values or membership were left out. */
  skippedFixtures: z.array(z.string()),
});
export type ShowPartsResult = z.infer<typeof showPartsResultSchema>;
