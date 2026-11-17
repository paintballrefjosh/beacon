import { z } from 'zod';
import { defineCommand } from '../define.js';
import { venueIdSchema } from '../../ids.js';
import { nameSchema } from '../../schemas/common.js';
import { venueSchema } from '../../schemas/venue.js';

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
  title: 'Delete venue',
  description: 'Permanently delete a venue. Fails if any show still uses it.',
  category: 'venue',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ venueId: venueIdSchema }),
  output: z.object({ venueId: venueIdSchema, deleted: z.literal(true) }),
});

export const venueCommands = [venueCreate, venueRename, venueDelete] as const;
