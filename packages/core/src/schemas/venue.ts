import { z } from 'zod';
import { showIdSchema, snapshotIdSchema, venueIdSchema } from '../ids.js';
import { nameSchema, timestampSchema } from './common.js';
import { fixtureValuesSchema } from './attribute-value.js';
import { cueNumberSchema } from './cuelist.js';
import { venueSceneSchema } from './scene.js';

/**
 * Which cuelist/cue counts as the venue's "house look" (SPEC §4.1, §10.3). Cuelists live in
 * shows and one venue serves many shows, so the target is named by **number**, which each show
 * resolves in its own cuelists: a show created with the default house look has a "House"
 * cuelist numbered 1000 whose cue 1 is the look.
 */
export const houseLookTargetSchema = z.object({
  cuelistNumber: z.number().int().min(1),
  /** Omitted = the cuelist's first cue. */
  cueNumber: cueNumberSchema.optional(),
});
export type HouseLookTarget = z.infer<typeof houseLookTargetSchema>;

export const venueSettingsSchema = z.object({
  /** Create the default "House Lights" preset and "House" cuelist for new venues. */
  createHouseLook: z.boolean().default(true),
  /** The cuelist/cue the Operator's "Restore House Look" action fires. */
  houseLook: houseLookTargetSchema.nullable().default(null),
  /**
   * Parked values (SPEC §5.1): fixture id -> attribute values an Admin pinned (e.g. a fixture
   * held at 0 while it is under repair). They live in the venue because fixtures do, so they
   * survive restarts and apply to every show of the venue. Plain values only (no preset refs).
   */
  parked: fixtureValuesSchema.default({}),
});
export type VenueSettings = z.infer<typeof venueSettingsSchema>;

/**
 * The 2D plan of a venue (SPEC §4.1, §10.2).
 *
 * **Coordinate convention** (shared by fixture `position`, the plan and, later, the 3D view).
 * Meters, right-handed, origin at the **downstage centre**: the middle of the stage edge that
 * faces the audience, at floor level.
 *
 * - `x`: left to right **as seen from the audience** (+x is audience-right, i.e. stage left).
 * - `y`: downstage to upstage, away from the audience (+y is toward the back wall; negative
 *   `y` is the house, e.g. a front-of-house position).
 * - `z`: height above the floor.
 *
 * The 2D plan draws this top-down with upstage at the top of the screen and +x to the right.
 * The stage outline spans `x` in `[-widthM / 2, widthM / 2]` and `y` in `[0, depthM]`.
 */
export const PLAN_ORIGINS = ['downstage-center'] as const;
/** Which of number and name a fixture label shows (`none`: neither; intensity is separate). */
export const PLAN_LABEL_MODES = ['number', 'name', 'both', 'none'] as const;
export const planLabelModeSchema = z.enum(PLAN_LABEL_MODES);
export type PlanLabelMode = z.infer<typeof planLabelModeSchema>;
/** When fixture labels show: always, or only on a hovered or selected fixture. */
export const PLAN_LABEL_VISIBILITIES = ['always', 'focus'] as const;
export const planLabelVisibilitySchema = z.enum(PLAN_LABEL_VISIBILITIES);
export type PlanLabelVisibility = z.infer<typeof planLabelVisibilitySchema>;

/** A floor-plan image under the fixtures, placed in meters (plan coordinates). */
export const planBackgroundSchema = z.object({
  /** The stored image (`GET /plan/background/{imageId}`), kept in the venue's own database. */
  imageId: z.uuid(),
  /** Centre of the image in plan coordinates (meters). */
  x: z.number().min(-10_000).max(10_000),
  y: z.number().min(-10_000).max(10_000),
  /** Size of the image in meters, before rotation. */
  widthM: z.number().positive().max(10_000),
  heightM: z.number().positive().max(10_000),
  opacity: z.number().min(0).max(1).default(0.5),
  /** Counter-clockwise rotation in degrees about the image centre, as drawn on the plan. */
  rotationDeg: z.number().min(-360).max(360).default(0),
});
export type PlanBackground = z.infer<typeof planBackgroundSchema>;

export const venuePlanSchema = z.object({
  /** Stage width (x extent, meters). */
  widthM: z.number().positive().max(1000).default(20),
  /** Stage depth (y extent, meters). */
  depthM: z.number().positive().max(1000).default(12),
  /** Grid spacing in meters; also the snap step. */
  gridM: z.number().min(0.01).max(100).default(0.5),
  /** Snap dragged fixtures to the grid (hold Alt in the plan to bypass). */
  snap: z.boolean().default(true),
  origin: z.enum(PLAN_ORIGINS).default('downstage-center'),
  background: planBackgroundSchema.optional(),
  labels: planLabelModeSchema.default('number'),
  /** Add the fixture's intensity (percent) to its label. */
  labelIntensity: z.boolean().default(false),
  labelVisibility: planLabelVisibilitySchema.default('always'),
});
export type VenuePlan = z.infer<typeof venuePlanSchema>;

/**
 * Venue metadata. Rig contents (fixtures, groups, venue presets) are separate entities that
 * live in the venue's own database.
 */
export const venueSchema = z.object({
  id: venueIdSchema,
  name: nameSchema,
  notes: z.string().max(5000).optional(),
  settings: venueSettingsSchema.default({ createHouseLook: true, houseLook: null, parked: {} }),
  plan: venuePlanSchema.optional(),
  /** 3D scene settings (room model, haze, floor); present once they were changed. */
  scene: venueSceneSchema.optional(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});
export type Venue = z.infer<typeof venueSchema>;

export const showSettingsSchema = z.object({
  /** Global tempo in BPM. */
  tempoBpm: z.number().min(1).max(999).default(120),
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

/**
 * Why an automatic snapshot was taken (SPEC §13): `service` is the restore point at the start of
 * a service, `import` the one before a Planning Center plan load, `restore` the safety copy taken
 * before a snapshot is restored, `auto` an Auto-save (the timed or change-counted snapshots an
 * Admin configures). Manual snapshots have no reason.
 */
export const SNAPSHOT_REASONS = ['service', 'import', 'restore', 'auto'] as const;
export type SnapshotReason = (typeof SNAPSHOT_REASONS)[number];

export const snapshotSchema = z.object({
  id: snapshotIdSchema,
  showId: showIdSchema,
  name: nameSchema,
  kind: z.enum(SNAPSHOT_KINDS),
  /** Why an automatic snapshot was taken; absent on manual snapshots and on older ones. */
  reason: z.enum(SNAPSHOT_REASONS).optional(),
  createdAt: timestampSchema,
});
export type Snapshot = z.infer<typeof snapshotSchema>;
