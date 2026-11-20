import { z } from 'zod';
import { fixtureProfileIdSchema } from '../ids.js';
import { patchSchema } from './fixture.js';
import { vec3Schema } from './common.js';

// My Virtual Rig (MVR, DIN 15801 / GDTF-Spec) import: the options of `venue.importMvr` and the
// preview it returns (SPEC §16 M9).

/** What to do with the fixtures of the file. */
export const MVR_FIXTURE_MODES = ['add', 'replace', 'skip'] as const;
export const mvrFixtureModeSchema = z.enum(MVR_FIXTURE_MODES);

export const mvrImportOptionsSchema = z.object({
  /** Report what would happen and change nothing. */
  dryRun: z.boolean().default(false),
  /**
   * `add`: create the fixtures (one that was already imported from this file, recognised by
   * its `mvr:<uuid>` tag, is skipped); `replace`: also update the fixtures that were imported
   * before, in place, so cues that use them keep working; `skip`: leave fixtures alone (import
   * only the room model).
   */
  fixtures: mvrFixtureModeSchema.default('add'),
  /**
   * Number the new fixtures one after another from `start` instead of using the file's
   * FixtureID values. Without it a fixture keeps its FixtureID when that is a free number and
   * otherwise gets the next free number (reported as a warning).
   */
  numbering: z.object({ start: z.number().int().min(1).max(999_999) }).optional(),
  /** Patch the fixtures as the file addresses them. Off: fixtures come in unpatched. */
  patch: z.boolean().default(true),
  /** Take positions and rotations from the file. Off: everything starts at the origin. */
  positions: z.boolean().default(true),
  /** Replace the venue's room model with the geometry of the file (see `geometry` in the preview). */
  roomModel: z.boolean().default(false),
});
export type MvrImportOptions = z.infer<typeof mvrImportOptionsSchema>;

export const MVR_PROFILE_STATUS = ['matched', 'imported', 'missing'] as const;

export const mvrFixturePreviewSchema = z.object({
  /** The fixture's `uuid` in the file (stored on the fixture as the tag `mvr:<uuid>`). */
  uuid: z.string(),
  name: z.string(),
  number: z.number().int().min(1),
  layer: z.string().optional(),
  profile: z.object({
    /**
     * `matched`: a profile already in the venue (same id, or same manufacturer, model and
     * revision); `imported`: the GDTF inside the file is (or would be) added to the venue;
     * `missing`: the file names a GDTF it does not contain and the venue has no match, so the
     * fixture is skipped.
     */
    status: z.enum(MVR_PROFILE_STATUS),
    profileId: fixtureProfileIdSchema.optional(),
    /** `Manufacturer Model` when known. */
    name: z.string().optional(),
    /** The `GDTFSpec` file name from the MVR. */
    gdtfSpec: z.string().optional(),
  }),
  mode: z.object({ name: z.string().optional(), found: z.boolean() }),
  /** What happens to the fixture: created, updated in place (`replace`) or left out. */
  action: z.enum(['add', 'update', 'skip']),
  /** Why a fixture is skipped. */
  skipReason: z.string().optional(),
  patch: patchSchema.nullable(),
  /** Meters / degrees in Beacon's frame (see `matrixToPose`). */
  position: vec3Schema,
  rotation: vec3Schema,
  /** The patch could not be applied (overlap, past address 512): the fixture comes in unpatched. */
  conflict: z.string().optional(),
});
export type MvrFixturePreview = z.infer<typeof mvrFixturePreviewSchema>;

export const mvrGeometryPreviewSchema = z.object({
  /** The object's name in the file. */
  name: z.string(),
  /** The geometry file inside the MVR archive. */
  file: z.string(),
  format: z.string(),
  /** How many scene objects place this file. */
  instances: z.number().int().min(0),
  bytes: z.number().int().min(0),
  status: z.enum(['used', 'skipped']),
  /** Why it is skipped, e.g. "unsupported format (.3ds)". */
  reason: z.string().optional(),
});
export type MvrGeometryPreview = z.infer<typeof mvrGeometryPreviewSchema>;

export const mvrPreviewSchema = z.object({
  /** MVR specification version of the file, e.g. `1.6`. */
  version: z.string().optional(),
  fixtures: z.array(mvrFixturePreviewSchema),
  geometry: z.array(mvrGeometryPreviewSchema),
  warnings: z.array(z.string()),
  summary: z.object({
    fixtures: z.number().int(),
    add: z.number().int(),
    update: z.number().int(),
    skip: z.number().int(),
    profilesImported: z.number().int(),
    patchConflicts: z.number().int(),
    /** Whether a room model would be built from the geometry (`roomModel` option). */
    roomModel: z.boolean(),
  }),
});
export type MvrPreview = z.infer<typeof mvrPreviewSchema>;

/** Result of `venue.importMvr`. */
export const mvrImportResultSchema = mvrPreviewSchema.extend({
  dryRun: z.boolean(),
  /** `false` for a dry run. */
  applied: z.boolean(),
});
export type MvrImportResult = z.infer<typeof mvrImportResultSchema>;

/** Response of `POST /venue/import/mvr`. */
export const mvrUploadSchema = z.object({
  /** Use it as `uploadId` in `venue.importMvr`; kept for about 30 minutes. */
  uploadId: z.uuid(),
  /** The preview with the default options. */
  preview: mvrPreviewSchema,
});
export type MvrUpload = z.infer<typeof mvrUploadSchema>;
