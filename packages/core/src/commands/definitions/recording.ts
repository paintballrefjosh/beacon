import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cueIdSchema, cuelistIdSchema, fixtureIdSchema } from '../../ids.js';
import { cueModeSchema, cueNumberSchema, cueRecordSchema } from '../../schemas/cuelist.js';
import { nameSchema } from '../../schemas/common.js';
import { presetCategoryIdSchema, presetSchema, presetScopeSchema } from '../../schemas/preset.js';
import { presetFamilySchema } from '../../schemas/preset-family.js';

// Recording (SPEC §5.2, §9.3). `cue.record` reads the CALLER's programmer buffer (the AI
// assistant builds its look in its own blind workspace, then records it), needs `program.edit`,
// is undoable and emits `show.changes`. After recording, the buffer is cleared unless
// `clearProgrammer: false` says otherwise. The buffer's effects (`programmer.setEffect`) are
// recorded with its values (merged by effect id, or replacing the cue's effects with
// `mode: "replace"`). The user's Live tab never records: values are copied from Live and pasted
// into a cue in the UI instead.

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
    'Clear the programmer after recording. Default: true; pass false to keep the values for ' +
      'another recording.',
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

export const presetRecordFromOutput = defineCommand({
  ...recording,
  name: 'preset.recordFromOutput',
  title: 'Record preset from current values',
  description:
    'Record a preset from the current values, read per fixture and attribute. Two sources: ' +
    '**Live** (no `cueId`, the default): what is playing now, i.e. the merged values of the ' +
    'running cuelists (fades and effects included), the live Live values and parked values; ' +
    'blind values are not on the output and are not read. Every attribute of a ticked family ' +
    'of a chosen fixture is returned, so a fixture at zero intensity is a real value. ' +
    'Intensity is exact before the masters: the cuelists are merged as if every cuelist master ' +
    'were full, and the Grand Master and Blackout are not applied (a fixture at 100% with a ' +
    'master at 50% or 0 records 100%). **A cue** (`cueId`): what that cue resolves to, i.e. ' +
    'the values it sets plus the values it carries from earlier cues (tracked, or held by a ' +
    'cuelist that holds unrecorded fixtures), whether or not it is running; preset references ' +
    'and colors are resolved to the values the cue would put out. Released fixtures and ' +
    'attributes the cue neither sets nor carries are not recorded; Live, parked values and ' +
    'masters play no part. ' +
    '`source` is the fixtures to read: `selected` (the `fixtureIds` given, else the ' +
    "caller's selection) or `all` (every patched fixture). `families` are the value types to " +
    "keep (Intensity, Color, Position, Beam, Other, Effects); default the category's own. Only " +
    'fixtures with a value for a ticked family are recorded. Colors are recorded as emitter ' +
    'values, positions as pan/tilt. By default values are stored per fixture; with ' +
    '`global: true` per profile (from the first fixture of each profile). Numbering, scope, ' +
    'naming and `merge` work as in `preset.record`. The `Effects` family (or `includeEffects`) ' +
    "also stores effects (an FX preset): the Live layer's effects (its own and those of FX " +
    'presets it references), or with `cueId` the effects the cue runs (its own, tracked ones ' +
    'and those of FX presets it references); with `source: selected` only the effects that run ' +
    'on a chosen fixture. They are stored without targets: applying the preset runs them on ' +
    'the fixtures it is applied to.',
  input: z.object({
    category: presetCategoryIdSchema,
    cueId: cueIdSchema
      .optional()
      .describe(
        "Read this cue's resolved values (its own and carried ones) instead of the Live values.",
      ),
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

export const recordingCommands = [cueRecord, presetRecordFromOutput] as const;
