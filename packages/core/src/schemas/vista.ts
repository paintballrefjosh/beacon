import { z } from 'zod';
import { nameSchema } from './common.js';
import { fixtureProfileSchema } from './profile.js';
import { showSchema, venueSchema } from './venue.js';

// Importing a Chroma-Q Vista show (SPEC §4.1): what the upload holds, the choices made for it and
// what will and will not come across.

/**
 * Fixtures drawn inside a matrix on the Vista view store positions relative to the matrix; the
 * origin says where its top left corner sits on the view.
 */
export const vistaBlockSchema = z.object({
  from: z.number().int().min(0),
  to: z.number().int().min(0),
  originX: z.number(),
  originY: z.number(),
});
export type VistaBlock = z.infer<typeof vistaBlockSchema>;

export const vistaTypeChoiceSchema = z.object({
  /** The fixture type name as it appears in the patch export. */
  type: z.string().min(1).max(200),
  profile: fixtureProfileSchema,
  modeId: z.string().min(1),
});
export type VistaTypeChoice = z.infer<typeof vistaTypeChoiceSchema>;

export const vistaImportSchema = z.object({
  venueName: nameSchema,
  showName: nameSchema,
  /** The text of Vista's patch export (CSV). */
  patch: z.string().max(1_000_000),
  types: z.array(vistaTypeChoiceSchema).max(200).default([]),
  /** Names of the cuelists to bring; all of them when left out. */
  cuelists: z.array(z.string()).optional(),
  /** Cue numbers in cue order, per cuelist name. Cues are numbered 1, 2, 3 otherwise. */
  cueNumbers: z.record(z.string(), z.array(z.string().max(20))).default({}),
  /** Where a wave effect sits against the cue's level. */
  effectSwing: z.enum(['above', 'around', 'below']).default('above'),
  layout: z
    .object({
      unitsPerMeter: z.number().min(1).max(10_000).default(60),
      blocks: z.array(vistaBlockSchema).max(20).default([]),
    })
    .prefault({}),
});
export type VistaImportInput = z.input<typeof vistaImportSchema>;

export const vistaFileSchema = z.object({
  /** Upload id for `check` and `import`; kept about 30 minutes. */
  source: z.string(),
  fixtures: z.number().int(),
  groups: z.number().int(),
  cuelists: z.array(
    z.object({ name: z.string(), cues: z.number().int(), effects: z.number().int() }),
  ),
});
export type VistaFile = z.infer<typeof vistaFileSchema>;

export const vistaReportSchema = z.object({
  /** Why the import cannot run yet. Empty when it can. */
  problems: z.array(z.string()),
  types: z.array(z.object({ type: z.string(), fixtures: z.number().int() })),
  fixtures: z.number().int(),
  /** Fixture numbers in the show file but not in the patch export. */
  leftOutFixtures: z.array(z.number().int()),
  /** Fixture numbers with no position on the Vista view. */
  unplaced: z.array(z.number().int()),
  groups: z.number().int(),
  cues: z.number().int(),
  presets: z.number().int(),
  /** Effects that will not be converted, with the number of cues each is in. */
  skippedEffects: z.array(z.object({ effect: z.string(), times: z.number().int() })),
  /** Cue values of settings the import does not know (zoom, focus, gobo, …). */
  skippedValues: z.number().int(),
});
export type VistaReport = z.infer<typeof vistaReportSchema>;

export const vistaImportResultSchema = z.object({
  show: showSchema,
  venue: venueSchema,
  report: vistaReportSchema,
});
export type VistaImportResult = z.infer<typeof vistaImportResultSchema>;
