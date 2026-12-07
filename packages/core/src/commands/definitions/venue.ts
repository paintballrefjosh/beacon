import { z } from 'zod';
import { defineCommand } from '../define.js';
import { venueIdSchema } from '../../ids.js';
import { hexColorSchema, nameSchema } from '../../schemas/common.js';
import { mvrImportOptionsSchema, mvrImportResultSchema } from '../../schemas/mvr.js';
import { sceneUnitSchema, venueSceneSchema } from '../../schemas/scene.js';
import {
  houseLookTargetSchema,
  planLabelModeSchema,
  planLabelVisibilitySchema,
  venuePlanSchema,
  venueSchema,
} from '../../schemas/venue.js';

export const venueCreate = defineCommand({
  name: 'venue.create',
  title: 'Create venue',
  description:
    'Create a venue (a rig: patch, positions, groups, venue presets). By default also creates the ' +
    '"House Lights" preset and "House" cuelist unless createHouseLook is false.',
  category: 'venue',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({
    name: nameSchema,
    notes: z.string().max(5000).optional(),
    createHouseLook: z.boolean().optional(),
    /**
     * The stage captions in the caller's language (default UPSTAGE and AUDIENCE). The Beacon UI
     * sends its own translation.
     */
    captions: z
      .object({ upstage: z.string().min(1).max(40), audience: z.string().min(1).max(40) })
      .optional(),
  }),
  output: venueSchema,
});

export const venueRename = defineCommand({
  name: 'venue.rename',
  idempotent: true,
  title: 'Rename venue',
  description: 'Change the name of a venue.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: false,
  showEdit: true,
  input: z.object({ venueId: venueIdSchema, name: nameSchema }),
  output: venueSchema,
});

export const venueDelete = defineCommand({
  name: 'venue.delete',
  mcp: false,
  destructive: true,
  title: 'Delete venue',
  description: 'Permanently delete a venue. Fails if any show still uses it.',
  category: 'venue',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ venueId: venueIdSchema }),
  output: z.object({ venueId: venueIdSchema, deleted: z.literal(true) }),
});

export const venueSetHouseLook = defineCommand({
  name: 'venue.setHouseLook',
  idempotent: true,
  title: 'Set house look',
  description:
    "Choose which cuelist (by number) and cue (by number, default the list's first cue) is the " +
    'venue\'s house look, the look the Operator\'s "Restore House Look" action fires. `null` ' +
    'clears it. Cuelists belong to shows, so every show of the venue resolves the number in its ' +
    'own cuelists.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: false,
  showEdit: true,
  input: z.object({ venueId: venueIdSchema, houseLook: houseLookTargetSchema.nullable() }),
  output: venueSchema,
});

/** Background fields of a `venue.setPlan` call (no defaults: omitted means unchanged). */
export const planBackgroundChangesSchema = z.object({
  imageId: z.uuid().optional(),
  x: z.number().min(-10_000).max(10_000).optional(),
  y: z.number().min(-10_000).max(10_000).optional(),
  widthM: z.number().positive().max(10_000).optional(),
  heightM: z.number().positive().max(10_000).optional(),
  opacity: z.number().min(0).max(1).optional(),
  rotationDeg: z.number().min(-360).max(360).optional(),
});

/** Plan fields a `venue.setPlan` call may change (no defaults: omitted means unchanged). */
export const planChangesSchema = z.object({
  widthM: z.number().positive().max(1000).optional(),
  depthM: z.number().positive().max(1000).optional(),
  gridM: z.number().min(0.01).max(100).optional(),
  snap: z.boolean().optional(),
  labels: planLabelModeSchema.optional(),
  labelIntensity: z.boolean().optional(),
  labelVisibility: planLabelVisibilitySchema.optional(),
  /**
   * `null` removes the background. An object merges into the current one; `imageId`, `x`, `y`,
   * `widthM` and `heightM` are all required when there is no background yet.
   */
  background: planBackgroundChangesSchema.nullable().optional(),
});
export type PlanChanges = z.infer<typeof planChangesSchema>;

export const venueSetPlan = defineCommand({
  name: 'venue.setPlan',
  idempotent: true,
  title: 'Set plan settings',
  description:
    "Change the open show's venue 2D plan: stage size (meters), grid, snap, label mode and the " +
    'background image placement, and what fixture labels show (number, name, intensity) and when (always, or only on a hovered or selected fixture). Only the given fields change. The background image itself is ' +
    'uploaded with `POST /plan/background`. Coordinates: origin at downstage centre, x to ' +
    'audience-right, y upstage, z up.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: planChangesSchema,
  output: venuePlanSchema,
});

const partialVec3 = z.object({
  x: z.number().min(-100_000).max(100_000).optional(),
  y: z.number().min(-100_000).max(100_000).optional(),
  z: z.number().min(-100_000).max(100_000).optional(),
});

/** Room model fields of a `venue.scene.update` call (no defaults: omitted means unchanged). */
export const sceneModelChangesSchema = z.object({
  /** A model uploaded with `POST /venue/scene/model`. Required when there is no model yet. */
  modelId: z.uuid().optional(),
  name: nameSchema.optional(),
  position: partialVec3.optional(),
  rotationDeg: partialVec3.optional(),
  scale: z.number().positive().max(10_000).optional(),
  units: sceneUnitSchema.optional(),
  upAxis: z.enum(['y', 'z']).optional(),
  visible: z.boolean().optional(),
});

/** Scene fields a `venue.scene.update` call may change. */
export const sceneChangesSchema = z.object({
  model: sceneModelChangesSchema.optional(),
  haze: z
    .object({ enabled: z.boolean().optional(), density: z.number().min(0).max(1).optional() })
    .optional(),
  floor: z
    .object({
      visible: z.boolean().optional(),
      /** `null` clears the color. */
      color: hexColorSchema.nullable().optional(),
    })
    .optional(),
});
export type SceneChanges = z.infer<typeof sceneChangesSchema>;

export const venueSceneUpdate = defineCommand({
  name: 'venue.scene.update',
  idempotent: true,
  title: 'Update 3D scene',
  description:
    "Change the open show's venue 3D scene: the room model's placement and visibility, haze " +
    'and the floor. Only the given fields change; vectors are partial. The model file itself ' +
    'is uploaded with `POST /venue/scene/model` (which also places it). Model placement: ' +
    '`p = position + R(rotationDeg) * (scale * unitMeters * A(upAxis) * v)`, in Beacon ' +
    'coordinates (meters, z up; origin downstage centre, x audience-right, y upstage).',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  mcp: false,
  input: sceneChangesSchema,
  output: venueSceneSchema,
});

export const venueSceneRemoveModel = defineCommand({
  name: 'venue.scene.removeModel',
  idempotent: true,
  title: 'Remove room model',
  description:
    'Remove the room model from the 3D scene. Haze and floor settings stay. Succeeds when ' +
    'there is no model. The stored file is kept for a day so undo can bring it back.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  mcp: false,
  input: z.object({}),
  output: venueSceneSchema,
});

export const venueImportMvr = defineCommand({
  name: 'venue.importMvr',
  title: 'Import MVR',
  description:
    "Import a My Virtual Rig (MVR) file into the open show's venue: fixtures (with their GDTF " +
    'profiles, patch, positions and rotations) and, optionally, the room geometry. Upload the ' +
    'file with `POST /venue/import/mvr` first and pass the returned `uploadId`. Use `dryRun` ' +
    'to preview: nothing changes and the result lists every fixture, the profile it resolves ' +
    'to, its patch and any conflict. Applying is one undo step. Fixtures whose patch overlaps ' +
    'another or does not fit are imported unpatched and reported.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  mcp: false,
  input: mvrImportOptionsSchema.extend({ uploadId: z.uuid() }),
  output: mvrImportResultSchema,
});

export const venueCommands = [
  venueCreate,
  venueRename,
  venueDelete,
  venueSetPlan,
  venueSetHouseLook,
  venueSceneUpdate,
  venueSceneRemoveModel,
  venueImportMvr,
] as const;
