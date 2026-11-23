import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cuelistIdSchema, cueIdSchema, fixtureIdSchema } from '../../ids.js';
import { cueModeSchema, cueNumberSchema, cueRecordSchema } from '../../schemas/cuelist.js';
import { nameSchema } from '../../schemas/common.js';
import {
  presetCategoryIdSchema,
  presetFamilySchema,
  presetSchema,
  presetScopeSchema,
} from '../../schemas/preset.js';

// Recording from the programmer (SPEC §5.2, §9.3). They read the CALLER's programmer buffer,
// need `program.edit`, are undoable and emit `show.changes`. After recording, the programmer
// is cleared when the server setting `programmer.clearAfterRecord` is on (default), unless
// `clearProgrammer` says otherwise. The programmer's effects (`programmer.setEffect`) are
// recorded with its values: into a cue (merged by effect id, or replacing the cue's effects with
// `mode: "replace"`) and into a preset's `effects` (an FX preset).

const recording = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

const recordAs = z
  .enum(['reference', 'values'])
  .default('reference')
  .describe(
    '`reference` (default) keeps preset references the programmer holds (SPEC §4.6); `values` ' +
      "resolves them to the preset's values.",
  );

const clearProgrammer = z
  .boolean()
  .optional()
  .describe(
    'Clear the programmer after recording. Default: the `programmer.clearAfterRecord` setting.',
  );

const recordFields = {
  cuelistId: cuelistIdSchema,
  cueNumber: cueNumberSchema
    .optional()
    .describe(
      'Cue number to record. Default: the next whole number (insert: between the current and next cue).',
    ),
  recordMode: cueModeSchema
    .optional()
    .describe(
      "`blocked` (default for a new cue): a full snapshot, i.e. the active cue's current look " +
        "plus the programmer. `tracking`: only the programmer's contents.",
    ),
  recordAs,
  name: nameSchema.optional(),
  clearProgrammer,
};

export const cueRecordResultSchema = z.object({
  cue: cueRecordSchema,
  /** False when an existing cue was merged into or replaced. */
  created: z.boolean(),
});

export const cueRecord = defineCommand({
  ...recording,
  name: 'cue.record',
  title: 'Record cue',
  description:
    "Record the caller's programmer into a cue. A new **blocked** cue is a full snapshot: " +
    "everything in the look of the cuelist's active cue (nothing when the cuelist is not " +
    "active) with the programmer's values over it; a **tracking** cue stores only the " +
    'programmer. `mode: "merge"` (default) merges into the cue with that number if it exists ' +
    '(its own mode is kept), `"replace"` overwrites its values (with `recordMode`, default the ' +
    'cue\'s mode), `"insert"` always creates a cue (CONFLICT if the number is taken; without a ' +
    'number it goes between the active cue and the next). Preset references are kept by ' +
    'reference unless `recordAs: "values"`. An empty programmer records nothing unless a ' +
    "blocked snapshot of an active look gives it content (CONFLICT otherwise). The programmer's " +
    'effects are recorded too: merged into the cue by effect id (`merge`), or replacing its ' +
    'effects (`replace`); a new blocked cue also keeps the effects of the active cue, like ' +
    'its values. A programmer with only effects is a valid recording.',
  input: z.object({
    ...recordFields,
    mode: z.enum(['merge', 'replace', 'insert']).default('merge'),
  }),
  output: cueRecordResultSchema,
});

export const cueInsert = defineCommand({
  ...recording,
  name: 'cue.insert',
  title: 'Insert cue',
  description:
    'Record the programmer as a NEW cue between the active cue and the next one (the same as ' +
    '`cue.record` with `mode: "insert"`). With `cueNumber` it uses that number instead ' +
    '(CONFLICT if taken).',
  input: z.object(recordFields),
  output: cueRecordResultSchema,
});

export const cueUpdateFromProgrammer = defineCommand({
  ...recording,
  name: 'cue.updateFromProgrammer',
  idempotent: true,
  title: 'Update cue from programmer',
  description:
    'Merge the caller\'s programmer into an existing cue (Vista "update"): programmed ' +
    "attributes replace the cue's, and its effects are added or replace the cue's by effect " +
    'id; everything else stays. Distinct from `cue.update`, which edits cue data directly.',
  input: z.object({
    cuelistId: cuelistIdSchema.optional(),
    cueId: cueIdSchema,
    recordAs,
    clearProgrammer,
  }),
  output: z.object({ cue: cueRecordSchema }),
});

export const presetRecordFromProgrammer = defineCommand({
  ...recording,
  name: 'preset.recordFromProgrammer',
  title: 'Record preset from programmer',
  description:
    "Record a preset from the caller's programmer (the Live overrides, not the output: see " +
    "`preset.recordFromOutput` for that). Only attributes of the category's families are " +
    'stored (`All` stores everything); preset references in the programmer are resolved ' +
    'to values (presets cannot reference presets). By default values are stored per fixture ' +
    '(`byFixture`); with `global: true` they are stored per profile (`byProfile`, from the first ' +
    'programmed fixture of each profile) so the preset applies to any fixture of that profile. ' +
    "Numbering, scope, naming and `merge` work as in `preset.record`. The programmer's effects " +
    "are stored in the preset's `effects` (an FX preset) when the category is `All` or " +
    "`includeEffects` is true (merged by effect id with `merge`, else replacing the preset's " +
    'effects); applying the preset then also starts them.',
  input: z.object({
    category: presetCategoryIdSchema,
    scope: presetScopeSchema.optional(),
    number: z.number().int().min(1).max(999_999).optional(),
    name: nameSchema.optional(),
    merge: z.boolean().default(false),
    global: z.boolean().default(false),
    includeEffects: z
      .boolean()
      .optional()
      .describe(
        "Store the programmer's effects in the preset. Default: only for a category that " +
          'records every family (`All`).',
      ),
    clearProgrammer,
  }),
  output: z.object({ preset: presetSchema, created: z.boolean() }),
});

export const presetRecordFromOutput = defineCommand({
  ...recording,
  name: 'preset.recordFromOutput',
  title: 'Record preset from output',
  description:
    'Record a preset from what the lights are doing now: the live output values (cues, Live ' +
    'overrides, parked values and fades in progress), read per fixture and attribute. ' +
    '`source` is the fixtures to read: `selected` (the `fixtureIds` given, else the ' +
    "caller's selection) or `all` (every patched fixture). `families` are the value types to " +
    "keep (Intensity, Color, Position, Beam, Other); default the category's own. Only " +
    'fixtures with an output for a ticked family are recorded, and a fixture at zero ' +
    'intensity is a real value. Intensity is recorded before the Grand Master, Blackout and ' +
    'cuelist masters: a fixture at 100% with the Grand Master at 50% records 100%. Colors ' +
    'are recorded as emitter values, positions as pan/tilt. By default values are stored per ' +
    'fixture; with `global: true` per profile (from the first fixture of each profile). ' +
    'Numbering, scope, naming and `merge` work as in `preset.record`. `includeEffects` also ' +
    "stores the Live layer's effects (an FX preset).",
  input: z.object({
    category: presetCategoryIdSchema,
    source: z.enum(['selected', 'all']).default('selected'),
    fixtureIds: z.array(fixtureIdSchema).optional(),
    families: z.array(presetFamilySchema).min(1).optional(),
    scope: presetScopeSchema.optional(),
    number: z.number().int().min(1).max(999_999).optional(),
    name: nameSchema.optional(),
    merge: z.boolean().default(false),
    global: z.boolean().default(false),
    includeEffects: z.boolean().default(false),
  }),
  output: z.object({ preset: presetSchema, created: z.boolean() }),
});

export const programmerCommitBlind = defineCommand({
  ...recording,
  name: 'programmer.commitBlind',
  idempotent: true,
  title: 'Commit blind edits',
  description:
    "Write the caller's staged (blind) values into the blind target set with " +
    '`programmer.setTarget`: merged into the target cue (values per attribute, effects by ' +
    'effect id), or into the target preset (category filtered, references resolved; effects ' +
    'only for an `All` preset). The output is not affected unless the target is playing.',
  input: z.object({ clearProgrammer }),
  output: z.object({
    target: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('cue'), cue: cueRecordSchema }),
      z.object({ kind: z.literal('preset'), preset: presetSchema }),
    ]),
  }),
});

export const recordingCommands = [
  cueRecord,
  cueInsert,
  cueUpdateFromProgrammer,
  presetRecordFromProgrammer,
  presetRecordFromOutput,
  programmerCommitBlind,
] as const;
