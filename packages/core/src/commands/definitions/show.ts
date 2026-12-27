import { z } from 'zod';
import { defineCommand } from '../define.js';
import {
  cuelistIdSchema,
  groupIdSchema,
  presetIdSchema,
  showIdSchema,
  snapshotIdSchema,
  venueIdSchema,
} from '../../ids.js';
import { nameSchema } from '../../schemas/common.js';
import { showPartsResultSchema, showPartsSourceSchema } from '../../schemas/show-parts.js';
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
  idempotent: true,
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
  mcp: false,
  destructive: true,
  title: 'Delete show',
  description:
    'Permanently delete a show. The currently open show is only deleted with `force: true`: it ' +
    'is closed first (every cuelist is released, the program is unloaded and no show is open ' +
    'afterwards); without `force` deleting the open show fails with CONFLICT.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({
    showId: showIdSchema,
    /** Also delete the show if it is the open one (closing it first). */
    force: z.boolean().optional(),
  }),
  output: z.object({
    showId: showIdSchema,
    deleted: z.literal(true),
    /** True when the show was the open one and was closed first. */
    closed: z.boolean().optional(),
  }),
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

export const snapshotRestore = defineCommand({
  name: 'snapshot.restore',
  mcp: false,
  destructive: true,
  title: 'Restore snapshot',
  description:
    "Replace a show's data with a snapshot of it. An automatic safety snapshot of the current " +
    'state is taken first, so a restore can itself be reverted by restoring that snapshot. ' +
    'The undo/redo history of the show is cleared and clients must reload it. Only the show ' +
    'file is restored: the venue (rig) is shared between shows and is left as it is.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ snapshotId: snapshotIdSchema }),
  output: z.object({
    show: showSchema,
    /** The snapshot that was restored. */
    snapshot: snapshotSchema,
    /** The automatic snapshot of the state that was replaced. */
    safetySnapshot: snapshotSchema,
  }),
});

export const snapshotDelete = defineCommand({
  name: 'snapshot.delete',
  mcp: false,
  destructive: true,
  title: 'Delete snapshots',
  description:
    'Delete snapshots for good, of any kind. The shows themselves are not changed. Ids that are ' +
    'already gone are skipped.',
  category: 'show',
  permission: 'show.manage',
  undoable: false,
  showEdit: true,
  input: z.object({ snapshotIds: z.array(snapshotIdSchema).min(1).max(1000) }),
  output: z.object({ snapshotIds: z.array(snapshotIdSchema) }),
});

export const showImportParts = defineCommand({
  name: 'show.importParts',
  mcp: false,
  title: 'Import parts of a show',
  description:
    'Bring groups, presets and cuelists of another show into the open one. The source is a show ' +
    'on this server (`showId`) or an uploaded show file (`uploadId` from `POST /shows/parts`). ' +
    'Everything picked is added as new: nothing is replaced, and a number that is taken becomes ' +
    'the lowest free one. Presets are added to the show. Groups and presets that a picked item ' +
    'uses come along unless they are already here. Lights are matched by id, then by number when ' +
    'the make and model are the same; values of other lights are left out. Imported cuelists do ' +
    'not play by themselves (`autoPlay` is off).',
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  input: z
    .object({
      source: showPartsSourceSchema,
      groupIds: z.array(groupIdSchema).max(10_000).default([]),
      presetIds: z.array(presetIdSchema).max(10_000).default([]),
      cuelistIds: z.array(cuelistIdSchema).max(10_000).default([]),
    })
    .refine((v) => v.groupIds.length + v.presetIds.length + v.cuelistIds.length > 0, {
      message: 'pick at least one group, preset or cuelist',
    }),
  output: showPartsResultSchema,
});

export const showCommands = [
  showCreate,
  showOpen,
  showRename,
  showDuplicate,
  showDelete,
  snapshotCreate,
  snapshotRestore,
  snapshotDelete,
  showImportParts,
] as const;
