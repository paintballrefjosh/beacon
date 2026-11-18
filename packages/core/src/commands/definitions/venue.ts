import { z } from 'zod';
import { defineCommand } from '../define.js';
import { venueIdSchema } from '../../ids.js';
import { nameSchema } from '../../schemas/common.js';
import {
  houseLookTargetSchema,
  planLabelModeSchema,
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
    'background image placement. Only the given fields change. The background image itself is ' +
    'uploaded with `POST /plan/background`. Coordinates: origin at downstage centre, x to ' +
    'audience-right, y upstage, z up.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: planChangesSchema,
  output: venuePlanSchema,
});

export const venueCommands = [
  venueCreate,
  venueRename,
  venueDelete,
  venueSetPlan,
  venueSetHouseLook,
] as const;
