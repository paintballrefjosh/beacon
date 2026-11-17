import { z } from 'zod';
import { defineCommand } from '../define.js';
import { showIdSchema, venueIdSchema } from '../../ids.js';
import { nameSchema } from '../../schemas/common.js';
import { showSchema, snapshotSchema } from '../../schemas/venue.js';

// Show management commands edit the catalogue of shows rather than the contents of the open
// show, so they are not undoable (use snapshots to recover). They are `showEdit` so Show Lock
// blocks them for non-UI actors.

export const showCreate = defineCommand({
  name: 'show.create',
  title: 'Create show',
  description: 'Create a new, empty show that uses the given venue.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({
    name: nameSchema,
    venueId: venueIdSchema,
    description: z.string().max(5000).optional(),
  }),
  output: showSchema,
});

export const showOpen = defineCommand({
  name: 'show.open',
  title: 'Open show',
  description: 'Open (switch to) an existing show. Changes what is loaded into the engine.',
  category: 'show',
  permission: 'show.open',
  undoable: false,
  liveOutput: true,
  showEdit: true,
  input: z.object({ showId: showIdSchema }),
  output: showSchema,
});

export const showRename = defineCommand({
  name: 'show.rename',
  title: 'Rename show',
  description: 'Change the name of a show.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ showId: showIdSchema, name: nameSchema }),
  output: showSchema,
});

export const showDuplicate = defineCommand({
  name: 'show.duplicate',
  title: 'Duplicate show',
  description: 'Copy a show (cuelists, cues, presets, effects, playback setup) into a new show.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ showId: showIdSchema, name: nameSchema.optional() }),
  output: showSchema,
});

export const showDelete = defineCommand({
  name: 'show.delete',
  title: 'Delete show',
  description: 'Permanently delete a show. The currently open show cannot be deleted.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ showId: showIdSchema }),
  output: z.object({ showId: showIdSchema, deleted: z.literal(true) }),
});

export const snapshotCreate = defineCommand({
  name: 'snapshot.create',
  title: 'Create snapshot',
  description:
    'Save a named snapshot (version) of the open show that can be restored later. ' +
    'Snapshots do not change output or show data, so Show Lock does not block them.',
  category: 'show',
  permission: 'program.edit',
  undoable: false,
  input: z.object({ name: nameSchema.optional() }),
  output: snapshotSchema,
});

export const showCommands = [
  showCreate,
  showOpen,
  showRename,
  showDuplicate,
  showDelete,
  snapshotCreate,
] as const;
