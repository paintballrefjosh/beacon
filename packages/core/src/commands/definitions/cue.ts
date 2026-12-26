import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cueMacrosSchema } from '../../schemas/app.js';
import { cuelistIdSchema, cueIdSchema, effectIdSchema, fixtureIdSchema } from '../../ids.js';
import { attributeKeySchema } from '../../attributes.js';
import { attributeValueSchema, fixtureValuesSchema } from '../../schemas/attribute-value.js';
import {
  effectInstanceSchema,
  effectTemplateSchema,
  playingEffectIdSchema,
} from '../../schemas/effect.js';
import {
  cueLinkSchema,
  cueModeSchema,
  cueNumberSchema,
  cueRecordSchema,
  cueTimingSchema,
  cueTriggerSchema,
  secondsSchema,
  timingStrictError,
} from '../../schemas/cuelist.js';
import { presetUnlinkedSchema } from '../../schemas/preset-family.js';
import { cueExternalRefSchema } from '../../schemas/external-ref.js';
import { fixtureValuesPatchSchema } from '../values-patch.js';

// Cue data commands: they edit what a cue stores. Recording a cue from the programmer
// (`cue.record`) is a separate command set. All need `program.edit` and are
// undoable. Cue numbers are positive decimals with at most two places ("1", "1.5", "10.25"),
// stored normalised ("1.50" -> "1.5") and unique per cuelist (CONFLICT).

const programming = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

/** A partial timing change: only the given fields change; `curve: null` clears the curve. */
export const cueTimingPatchSchema = z.strictObject(
  {
    fadeSec: secondsSchema.optional(),
    curve: cueTimingSchema.shape.curve.nullable().optional(),
  },
  { error: timingStrictError },
);
export type CueTimingPatch = z.infer<typeof cueTimingPatchSchema>;

const stopEffectsSchema = z
  .array(effectIdSchema)
  .max(200)
  .describe(
    'Ids of effects inherited from earlier cues that this cue stops. Only a tracking cue ' +
      'uses it (a blocked cue runs just its own effects).',
  );

/** A change to the cue's own effects that leaves the ones it does not name alone. */
const effectsPatchSchema = z.strictObject({
  remove: z.array(effectIdSchema).max(200).describe('Ids of effects to take out of the cue.'),
});

/** A change to the stopped effects that leaves the ids it does not name alone. */
const stopEffectsPatchSchema = z.strictObject({
  add: z.array(effectIdSchema).max(200).optional().describe('Inherited effects to stop as well.'),
  remove: z.array(effectIdSchema).max(200).optional().describe('Stopped effects to resume.'),
});

const cueName = z.string().trim().max(200);
const cueNotes = z.string().max(5000);

/** Fields of `cue.create` besides the cuelist (the REST body of `POST /cuelists/{id}/cues`). */
export const cueCreateShape = {
  number: cueNumberSchema.optional(),
  afterCueId: cueIdSchema.optional(),
  atStart: z.boolean().optional(),
  name: cueName.default(''),
  notes: cueNotes.optional(),
  mode: cueModeSchema.default('blocked'),
  values: fixtureValuesSchema.default({}),
  effects: z.array(effectInstanceSchema).default([]),
  stopEffects: stopEffectsSchema.optional(),
  timing: cueTimingSchema.optional(),
  trigger: cueTriggerSchema.default({ kind: 'go' }),
  link: cueLinkSchema.optional(),
  markEnabled: z.boolean().default(true),
  restartEffects: z.boolean().optional(),
  macros: cueMacrosSchema.optional(),
  externalRef: cueExternalRefSchema.optional(),
};

const createPlacement = (v: {
  number?: string | undefined;
  afterCueId?: string | undefined;
  atStart?: boolean | undefined;
}): boolean =>
  [v.number !== undefined, v.afterCueId !== undefined, v.atStart === true].filter(Boolean).length <=
  1;
const createPlacementIssue = {
  message: 'give at most one of number, afterCueId and atStart',
  path: ['number'],
};

export const cueCreateBodySchema = z
  .object(cueCreateShape)
  .refine(createPlacement, createPlacementIssue);

export const cueCreate = defineCommand({
  ...programming,
  name: 'cue.create',
  title: 'Create cue',
  description:
    'Add a cue to a cuelist. Without `number` it is numbered automatically: appended after the ' +
    'last cue as the next whole number, or, with `afterCueId` / `atStart`, placed between its ' +
    'neighbours using one decimal (5 and 6 give 5.5) and then two (5.1 and 5.2 give 5.15); ' +
    'CONFLICT when the neighbours are adjacent. Values are `fixture id -> attribute -> value` ' +
    '(raw, capability, color or preset reference); fixtures must exist in the venue. Defaults: ' +
    'blocked mode, 2 s fades, manual GO trigger, move-in-black on.',
  input: z
    .object({ cuelistId: cuelistIdSchema, ...cueCreateShape })
    .refine(createPlacement, createPlacementIssue),
  output: cueRecordSchema,
});

/** Fields of `cue.update` besides the cue id (the REST body of `PATCH .../cues/{cueId}`). */
export const cueUpdateShape = {
  number: cueNumberSchema.optional(),
  name: cueName.optional(),
  notes: cueNotes.nullable().optional(),
  mode: cueModeSchema.optional(),
  values: fixtureValuesSchema.optional(),
  valuesPatch: fixtureValuesPatchSchema.optional(),
  effects: z.array(effectInstanceSchema).optional(),
  effectsPatch: effectsPatchSchema.optional(),
  stopEffects: stopEffectsSchema.nullable().optional(),
  stopEffectsPatch: stopEffectsPatchSchema.optional(),
  timing: cueTimingPatchSchema.optional(),
  trigger: cueTriggerSchema.optional(),
  link: cueLinkSchema.nullable().optional(),
  markEnabled: z.boolean().optional(),
  restartEffects: z.boolean().optional(),
  macros: cueMacrosSchema.optional(),
  externalRef: cueExternalRefSchema.nullable().optional(),
};

/** Each list can be replaced or patched in one call, not both. */
const updateValues = (v: { values?: unknown; valuesPatch?: unknown }): boolean =>
  v.values === undefined || v.valuesPatch === undefined;
const updateValuesIssue = {
  message: 'give values or valuesPatch, not both',
  path: ['valuesPatch'],
};
const updateEffects = (v: { effects?: unknown; effectsPatch?: unknown }): boolean =>
  v.effects === undefined || v.effectsPatch === undefined;
const updateEffectsIssue = {
  message: 'give effects or effectsPatch, not both',
  path: ['effectsPatch'],
};
const updateStops = (v: { stopEffects?: unknown; stopEffectsPatch?: unknown }): boolean =>
  v.stopEffects === undefined || v.stopEffectsPatch === undefined;
const updateStopsIssue = {
  message: 'give stopEffects or stopEffectsPatch, not both',
  path: ['stopEffectsPatch'],
};

export const cueUpdateBodySchema = z
  .object(cueUpdateShape)
  .refine(updateValues, updateValuesIssue)
  .refine(updateEffects, updateEffectsIssue)
  .refine(updateStops, updateStopsIssue);

export const cueUpdate = defineCommand({
  ...programming,
  name: 'cue.update',
  idempotent: true,
  title: 'Update cue',
  description:
    "Change any fields of a cue. `values` replaces all of the cue's values; `valuesPatch` edits " +
    'them: `remove` entries (a fixture, or one attribute of it) are applied first, then `set` ' +
    'is merged in per attribute (give `values` or `valuesPatch`, not both). `timing` changes ' +
    "only the given timing fields. `effects` replaces the cue's own effects; `stopEffects` " +
    '(tracking cues) lists inherited effect ids to stop. `effectsPatch.remove` and ' +
    '`stopEffectsPatch.add` / `.remove` change only the effects they name (give a list or ' +
    'its patch, not both). `notes: null`, `link: null` and ' +
    '`stopEffects: null` clear them. `macros` replaces the list of macros of connected apps (see ' +
    '`GET /apps`) that run when the cue starts. Renumbering is ' +
    '`number` (CONFLICT when taken; see also `cue.move`).',
  input: z
    .object({ cueId: cueIdSchema, ...cueUpdateShape })
    .refine(updateValues, updateValuesIssue)
    .refine(updateEffects, updateEffectsIssue)
    .refine(updateStops, updateStopsIssue),
  output: cueRecordSchema,
});

/** The REST-free input of `cue.setValues` (the cue editing the 2D plan and Programmer do). */
export const cueSetValuesInput = z
  .object({
    cueId: cueIdSchema,
    fixtureIds: z
      .array(fixtureIdSchema)
      .min(1)
      .max(5000)
      .describe('The fixtures the change applies to (those without the attribute are skipped).'),
    set: z
      .record(attributeKeySchema, attributeValueSchema)
      .optional()
      .describe(
        'Attribute key -> value, set on every target fixture that has the attribute (a color ' +
          'intent is the attribute `Color`). Several attributes are one change.',
      ),
    release: z
      .array(attributeKeySchema)
      .max(200)
      .optional()
      .describe(
        'Attributes to take OUT of the cue for the target fixtures. A bare name (`ColorAdd_R`) ' +
          'removes every cell of it; `Color` removes the color intent; `Name.N` one cell. ' +
          'Applied before `set`.',
      ),
  })
  .refine((v) => Object.keys(v.set ?? {}).length > 0 || (v.release?.length ?? 0) > 0, {
    message: 'give at least one attribute in `set` or `release`',
    path: ['set'],
  });

export const cueSetValues = defineCommand({
  ...programming,
  name: 'cue.setValues',
  idempotent: true,
  title: 'Edit cue values',
  description:
    'Set or release attribute values of some fixtures INSIDE a cue, without touching the ' +
    'output (unless the cue is the active cue of a running cuelist, which then shows the new ' +
    'value at once). This is what editing a selected cue from the 2D plan or the Programmer ' +
    'does. `set` merges per attribute and keeps a color intent winning over older explicit ' +
    'color channels, like the programmer. A **blocked** cue keeps everything else it holds ' +
    '(the whole look); a **tracking** cue stores only the changed values (the rest still ' +
    'tracks from earlier cues). `release` removes values from the cue: in a blocked cue the ' +
    "fixture then follows the cuelist's unrecorded-fixtures rule, in a tracking cue it goes " +
    'back to what earlier cues give it. Undoable; a burst of edits to the same attributes ' +
    '(a fader drag) merges into one undo step. Unlike `cue.update` with `valuesPatch` it ' +
    'skips fixtures that lack the attribute and resolves color precedence. Changing a value ' +
    'that a preset gives unlinks the fixture from that preset from this cue on (`unlinked`): ' +
    'it keeps the values, and later changes to the preset no longer reach it. The ' +
    '`presets.unlink` setting says whether only that kind of value is unlinked or all.',
  input: cueSetValuesInput,
  output: z.object({
    cue: cueRecordSchema,
    applied: z.array(fixtureIdSchema),
    skipped: z.array(fixtureIdSchema),
    /** Presets the change unlinked fixtures from, in this cue and what tracks from it. */
    unlinked: z.array(presetUnlinkedSchema).optional(),
  }),
});

export const cueSetEffect = defineCommand({
  ...programming,
  name: 'cue.setEffect',
  title: 'Edit a cue effect',
  description:
    'Add an effect to a cue, or change one that plays in it, without touching the output (unless ' +
    'the cue is the active cue of a running cuelist). `replaces` is the id of the effect to ' +
    'change (default: `effect.id`): one stored in the cue changes in place; one tracked from an ' +
    'earlier cue is stored in this cue under the same id, so it changes from this cue on; one a ' +
    'preset gives (`presetId:effectId`) becomes a copy of its own for every fixture it runs on, ' +
    'unlinked from the preset from this cue on (`unlinked`). `fixtureIds` changes it for those ' +
    'fixtures only, and the rest keep it as it was. Without an effect to change, `effect` is ' +
    'added and needs targets; CONFLICT when another effect already drives the same attributes ' +
    'there. Undoable. The output has the effect as stored.',
  input: z.object({
    cueId: cueIdSchema,
    effect: effectTemplateSchema,
    replaces: playingEffectIdSchema.optional(),
    fixtureIds: z.array(fixtureIdSchema).min(1).max(5000).optional(),
  }),
  output: z.object({
    cue: cueRecordSchema,
    effect: effectInstanceSchema,
    unlinked: z.array(presetUnlinkedSchema).optional(),
  }),
});

export const cueRemoveEffect = defineCommand({
  ...programming,
  name: 'cue.removeEffect',
  title: 'Remove a cue effect',
  description:
    'Stop an effect that plays in a cue, from this cue on: one stored in the cue is removed, a ' +
    'tracked one is listed in `stopEffects`, and one a preset gives (`presetId:effectId`) is ' +
    "left out by unlinking the preset's effects. `fixtureIds` takes only those fixtures out of " +
    'the effect. Undoable.',
  input: z.object({
    cueId: cueIdSchema,
    effectId: playingEffectIdSchema,
    fixtureIds: z.array(fixtureIdSchema).min(1).max(5000).optional(),
  }),
  output: z.object({
    cue: cueRecordSchema,
    unlinked: z.array(presetUnlinkedSchema).optional(),
  }),
});

export const cuePasteValues = defineCommand({
  ...programming,
  name: 'cue.pasteValues',
  idempotent: true,
  title: 'Paste values into cues',
  description:
    'Merge a set of per-fixture values (and effects) INTO existing cues, per attribute: what the ' +
    'UI does when fixture settings copied from a cue or from Live are pasted. `values` is ' +
    'fixture id -> attribute key -> value (as stored in cues, preset references included); ' +
    'attributes a fixture does not have are skipped, a color intent wins over older explicit ' +
    'color channels, and everything else in the cue (other fixtures, timing, trigger, link, ' +
    'mode...) stays. `effects` are added to the cue (the same effect id replaces). One undo ' +
    'step for all the cues. CONFLICT when no value can be applied to any cue.',
  input: z.object({
    cueIds: z.array(cueIdSchema).min(1).max(1000),
    values: fixtureValuesSchema,
    effects: z.array(effectInstanceSchema).max(200).optional(),
  }),
  output: z.object({
    cues: z.array(cueRecordSchema),
    /** Attribute values written (summed over the cues). */
    applied: z.number().int().min(0),
    /** Fixtures that received nothing. */
    skipped: z.array(fixtureIdSchema),
    unlinked: z.array(presetUnlinkedSchema).optional(),
  }),
});

export const cueDelete = defineCommand({
  ...programming,
  name: 'cue.delete',
  destructive: true,
  title: 'Delete cues',
  description:
    'Delete cues. Links in other cues of the same list that pointed at a deleted cue are ' +
    'cleared. Fails (NOT_FOUND) without deleting anything if any id is unknown.',
  input: z.object({ cueIds: z.array(cueIdSchema).min(1).max(1000) }),
  output: z.object({ cueIds: z.array(cueIdSchema) }),
});

export const cueMove = defineCommand({
  ...programming,
  name: 'cue.move',
  idempotent: true,
  title: 'Renumber cue',
  description:
    'Give a cue a new number, which moves it within the cuelist. Rejected (CONFLICT) when ' +
    'another cue in the list already has that number.',
  input: z.object({ cueId: cueIdSchema, number: cueNumberSchema }),
  output: cueRecordSchema,
});

export const cueSetMode = defineCommand({
  ...programming,
  name: 'cue.setMode',
  idempotent: true,
  title: 'Set cue mode',
  description:
    'Set a cue to "blocked" (it records everything it should show) or "tracking" (it only ' +
    'changes what it records; the rest carries over from the previous cue).',
  input: z.object({ cueId: cueIdSchema, mode: cueModeSchema }),
  output: cueRecordSchema,
});

export const cueSetTiming = defineCommand({
  ...programming,
  name: 'cue.setTiming',
  idempotent: true,
  title: 'Set cue timing',
  description:
    'Change the timing of a cue (one fade time in seconds, curve) and/or ' +
    'its trigger (manual GO, follow, wait). Only the given fields change.',
  input: z
    .object({
      cueId: cueIdSchema,
      timing: cueTimingPatchSchema.optional(),
      trigger: cueTriggerSchema.optional(),
    })
    .refine((v) => v.timing !== undefined || v.trigger !== undefined, {
      message: 'give timing and/or trigger',
      path: ['timing'],
    }),
  output: cueRecordSchema,
});

export const cueRenumber = defineCommand({
  ...programming,
  name: 'cue.renumber',
  idempotent: true,
  title: 'Renumber cuelist',
  description:
    'Renumber every cue of a cuelist in order: the first gets `start`, the next `start + step`, ' +
    'and so on (defaults 1 and 1). Cue ids, values and links are unchanged.',
  input: z.object({
    cuelistId: cuelistIdSchema,
    start: cueNumberSchema.default('1'),
    step: cueNumberSchema.default('1'),
  }),
  output: z.object({ cuelistId: cuelistIdSchema, cues: z.array(cueRecordSchema) }),
});

/** A cue to add with `cue.paste`: everything `cue.create` takes except where it goes. */
const {
  number: _number,
  afterCueId: _after,
  atStart: _atStart,
  ...pasteInsertShape
} = cueCreateShape;
/** A cue to change with `cue.paste`: everything `cue.update` takes except its number. */
const { number: _updateNumber, externalRef: _ref, ...pasteUpdateShape } = cueUpdateShape;

export const cuePaste = defineCommand({
  ...programming,
  name: 'cue.paste',
  title: 'Paste cues',
  description:
    'Add cues to a cuelist and/or change cues of it in one step (one undo). `insert` cues are ' +
    'numbered between their neighbours like `cue.create`: the first goes after `afterCueId` ' +
    '(or at the start with `atStart`, or after the last cue), each next one after the one ' +
    'before it. `update` entries are `cue.update` without a number. Nothing changes when ' +
    'anything fails (for example CONFLICT when there is no free cue number at that position).',
  input: z
    .object({
      cuelistId: cuelistIdSchema,
      afterCueId: cueIdSchema.optional(),
      atStart: z.boolean().optional(),
      insert: z.array(z.object(pasteInsertShape)).max(200).default([]),
      update: z
        .array(
          z
            .object({ cueId: cueIdSchema, ...pasteUpdateShape })
            .refine(updateValues, updateValuesIssue)
            .refine(updateEffects, updateEffectsIssue)
            .refine(updateStops, updateStopsIssue),
        )
        .max(200)
        .default([]),
    })
    .refine((v) => !(v.afterCueId !== undefined && v.atStart === true), {
      message: 'give at most one of afterCueId and atStart',
      path: ['afterCueId'],
    })
    .refine((v) => v.insert.length + v.update.length > 0, {
      message: 'give at least one cue to insert or update',
      path: ['insert'],
    }),
  output: z.object({
    created: z.array(cueRecordSchema),
    updated: z.array(cueRecordSchema),
  }),
});

export const cueDataCommands = [
  cueCreate,
  cuePaste,
  cueUpdate,
  cueSetValues,
  cueSetEffect,
  cueRemoveEffect,
  cuePasteValues,
  cueDelete,
  cueMove,
  cueSetMode,
  cueSetTiming,
  cueRenumber,
] as const;
