import { z } from 'zod';
import { timestampSchema } from './common.js';

// References from Beacon data to the outside system it was imported from (SPEC §12.2: Planning
// Center Services). They are plain data: no handler logic lives here.

/** A Planning Center resource id: numeric text, but only characters that are safe in a URL path. */
export const pcoIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, 'expected a Planning Center id');
export type PcoId = z.infer<typeof pcoIdSchema>;

/** How a Planning Center item's text is put into a cue's notes. */
export const PCO_NOTES_MODES = ['description', 'notes', 'both', 'none'] as const;
export const pcoNotesModeSchema = z.enum(PCO_NOTES_MODES);
export type PcoNotesMode = z.infer<typeof pcoNotesModeSchema>;

/**
 * How plan items become cues. Stored on the cuelist (`externalRef.options`) so a re-sync maps the
 * plan the same way the import did.
 */
export const pcoMappingOptionsSchema = z.object({
  /** Header items become cues named like "— Worship —" (true) or are skipped (false). */
  includeHeaders: z.boolean().default(true),
  /** Items before (`pre`) and after (`post`) the service itself. */
  includePrePost: z.boolean().default(true),
  /** What goes into the cue notes: the item description, its item notes, both, or nothing. */
  notes: pcoNotesModeSchema.default('both'),
  /** Only item notes of these categories (e.g. "Lighting"; case-insensitive). Empty/absent = all. */
  noteCategories: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  /** Append the song key to song cue names: "Amazing Grace (G)". */
  songKey: z.boolean().default(false),
});
export type PcoMappingOptions = z.infer<typeof pcoMappingOptionsSchema>;

/** A cue's link to the Planning Center plan item it was made from. */
export const cueExternalRefSchema = z.object({
  source: z.literal('pco'),
  planId: pcoIdSchema,
  itemId: pcoIdSchema,
});
export type CueExternalRef = z.infer<typeof cueExternalRefSchema>;

/** A cuelist's link to the Planning Center plan it was imported from (for `pco.syncPlan`). */
export const cuelistExternalRefSchema = z.object({
  source: z.literal('pco'),
  serviceTypeId: pcoIdSchema,
  planId: pcoIdSchema,
  importedAt: timestampSchema,
  /** Set by `pco.syncPlan` when it changed the cuelist. */
  syncedAt: timestampSchema.optional(),
  /** The mapping used by the import; a re-sync uses it unless told otherwise. */
  options: pcoMappingOptionsSchema.optional(),
});
export type CuelistExternalRef = z.infer<typeof cuelistExternalRefSchema>;
