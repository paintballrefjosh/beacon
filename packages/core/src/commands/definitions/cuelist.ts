import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cuelistIdSchema } from '../../ids.js';
import { nameSchema, normalizedSchema } from '../../schemas/common.js';
import {
  cuelistRecordSchema,
  backFromFirstChoiceSchema,
  cuelistWithCuesSchema,
  secondsSchema,
  effectSyncSchema,
} from '../../schemas/cuelist.js';
import { cuelistTimecodeSchema } from '../../schemas/timecode.js';

// Cuelist data commands (the playback commands are in `playback.ts`). They edit the open show,
// need `program.edit`, and are undoable. Cuelist numbers are unique per show.

const cuelistNumber = z.number().int().min(1).max(999_999);

const programming = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

/** The settings of a cuelist (everything but id, number and name). */
const settingsShape = {
  priority: z.number().int().min(-1000).max(1000),
  intensityMerge: z.enum(['HTP', 'LTP']),
  unrecordedFixtures: z.enum(['release', 'hold']),
  releaseTimeSec: secondsSchema,
  wrap: z.boolean(),
  backFromFirst: backFromFirstChoiceSchema,
  masterLevel: normalizedSchema,
  autoPlay: z.boolean(),
  macrosOnDirect: z.boolean(),
  effectSync: effectSyncSchema,
} as const;

export const cuelistCreate = defineCommand({
  ...programming,
  name: 'cuelist.create',
  title: 'Create cuelist',
  description:
    'Create an empty cuelist in the open show. `number` defaults to the lowest unused cuelist ' +
    'number (numbers are unique per show: CONFLICT). Defaults: priority 0, HTP intensity, ' +
    'unrecorded fixtures released, 2 s release, no wrap, Back on cue 1 follows the general ' +
    'setting, master 1, no auto play, effects counted from the cuelist start.',
  input: z.object({
    name: nameSchema,
    number: cuelistNumber.optional(),
    priority: settingsShape.priority.default(0),
    intensityMerge: settingsShape.intensityMerge.default('HTP'),
    unrecordedFixtures: settingsShape.unrecordedFixtures.default('release'),
    releaseTimeSec: settingsShape.releaseTimeSec.default(2),
    wrap: settingsShape.wrap.default(false),
    backFromFirst: settingsShape.backFromFirst.default('default'),
    masterLevel: settingsShape.masterLevel.default(1),
    autoPlay: settingsShape.autoPlay.default(false),
    macrosOnDirect: settingsShape.macrosOnDirect.default(false),
    effectSync: settingsShape.effectSync.default('cuelist'),
  }),
  output: cuelistRecordSchema,
});

export const cuelistUpdate = defineCommand({
  ...programming,
  name: 'cuelist.update',
  idempotent: true,
  title: 'Update cuelist',
  description:
    'Change a cuelist: name, number, priority, intensity merge (HTP/LTP), what happens to ' +
    'fixtures a cue does not record (release/hold), release time, wrap, what Back does on the ' +
    'first cue (`backFromFirst`: default = the general setting, stay = stay on cue 1 (a wrapping ' +
    'list goes to its last cue), release = release the cuelist, last = go to the last cue), ' +
    'master level, auto play (`autoPlay`: run GO on the cuelist by itself each time a show has opened), whether Back and going straight to a cue also run its macros (`macrosOnDirect`), where its effects count from (`effectSync`: cuelist = the GO that started the cuelist, tempo = the shared tempo beat) and timecode settings. Only the given fields change (`timecode: null` turns timecode off). ' +
    '`timecode` is { enabled, source (a MIDI surface id with mtcIn, or "internal"), rate? (24, ' +
    '25, 29.97 drop-frame or 30; default: the source rate), offsetFrames? (added to incoming ' +
    'timecode), followMode (chase | trigger) }; cues with a timecode trigger then fire from ' +
    'it. Cues are untouched.',
  input: z.object({
    cuelistId: cuelistIdSchema,
    name: nameSchema.optional(),
    number: cuelistNumber.optional(),
    priority: settingsShape.priority.optional(),
    intensityMerge: settingsShape.intensityMerge.optional(),
    unrecordedFixtures: settingsShape.unrecordedFixtures.optional(),
    releaseTimeSec: settingsShape.releaseTimeSec.optional(),
    wrap: settingsShape.wrap.optional(),
    backFromFirst: settingsShape.backFromFirst.optional(),
    masterLevel: settingsShape.masterLevel.optional(),
    autoPlay: settingsShape.autoPlay.optional(),
    macrosOnDirect: settingsShape.macrosOnDirect.optional(),
    effectSync: settingsShape.effectSync.optional(),
    timecode: cuelistTimecodeSchema.nullable().optional(),
  }),
  output: cuelistRecordSchema,
});

export const cuelistDelete = defineCommand({
  ...programming,
  name: 'cuelist.delete',
  destructive: true,
  title: 'Delete cuelist',
  description: 'Delete a cuelist and all of its cues. Undo restores the cuelist and its cues.',
  input: z.object({ cuelistId: cuelistIdSchema }),
  output: z.object({
    cuelistId: cuelistIdSchema,
    deleted: z.literal(true),
    deletedCues: z.number().int().min(0),
  }),
});

export const cuelistDuplicate = defineCommand({
  ...programming,
  name: 'cuelist.duplicate',
  title: 'Duplicate cuelist',
  description:
    'Copy a cuelist and all of its cues (new ids; cue links are re-pointed at the copies). ' +
    '`name` defaults to "<name> copy"; `number` to the lowest unused cuelist number.',
  input: z.object({
    cuelistId: cuelistIdSchema,
    name: nameSchema.optional(),
    number: cuelistNumber.optional(),
  }),
  output: cuelistWithCuesSchema,
});

export const cuelistDataCommands = [
  cuelistCreate,
  cuelistUpdate,
  cuelistDelete,
  cuelistDuplicate,
] as const;
