import { z } from 'zod';
import { defineCommand } from '../define.js';
import { attributeKeySchema } from '../../attributes.js';
import { fixtureIdSchema, groupIdSchema, presetIdSchema, venueIdSchema } from '../../ids.js';
import {
  attributeValueSchema,
  attributeValuesSchema,
  fixtureValuesSchema,
} from '../../schemas/attribute-value.js';
import { colorIntentSchema } from '../../schemas/color.js';
import { normalizedSchema } from '../../schemas/common.js';
import {
  effectInstanceSchema,
  effectTemplateSchema,
  playingEffectIdSchema,
} from '../../schemas/effect.js';
import { presetUnlinkedSchema } from '../../schemas/preset-family.js';
import { programmerModeSchema, relativeValueSchema } from '../../protocol/state.js';

// The programmer (SPEC §5.1, §9.3). Every actor (user, token, surface) has their own buffer:
// a fixture selection, the programmed values and a mode (`live` or `blind`). The engine's live
// programmer layer is the merge of all buffers in `live` mode (last write wins per fixture and
// attribute); `blind` buffers never touch the output. Only API tokens can be blind (MCP ones start
// so); a person always edits Live.
//
// All of these need `program.edit`; editing a live buffer additionally needs
// `programmer.live` (checked when the command runs, so a token without it works in blind). Selection commands only move the actor's
// own selection, but highlight follows it, so like the others they are `liveOutput` and are
// blocked for API/MCP actors while Show Lock is on.

const selectionCommand = {
  category: 'selection',
  permission: 'program.edit',
  undoable: false,
  liveOutput: true,
} as const;

const programmerCommand = {
  category: 'programmer',
  permission: 'program.edit',
  undoable: false,
  liveOutput: true,
} as const;

const MAX_FIXTURES = 5000;
const fixtureIdList = z.array(fixtureIdSchema).max(MAX_FIXTURES);

/** An optional fixture list; when omitted a command targets the current selection. */
const targetFixtures = fixtureIdList
  .min(1)
  .optional()
  .describe('Fixtures to edit. Default: the current selection.');

export const selectionResultSchema = z.object({
  /** The actor's current selection, in order. */
  selection: z.array(fixtureIdSchema),
  /** Set while stepping with `selection.next` / `selection.prev`. */
  stepping: z.object({ index: z.number().int().min(0), total: z.number().int().min(1) }).nullable(),
});

const selectionInput = z
  .object({
    fixtureIds: fixtureIdList.optional(),
    groupIds: z.array(groupIdSchema).max(500).optional(),
  })
  .refine((v) => v.fixtureIds !== undefined || v.groupIds !== undefined, {
    message: 'give fixtureIds and/or groupIds',
    path: ['fixtureIds'],
  });

export const selectionSet = defineCommand({
  ...selectionCommand,
  name: 'selection.set',
  idempotent: true,
  title: 'Set selection',
  description:
    "Replace the caller's fixture selection. Fixtures come first (in the order given), then " +
    'the members of each group in group order; duplicates keep their first position. Unknown ' +
    'ids are NOT_FOUND. An empty list clears the selection. Ends any stepping.',
  input: selectionInput,
  output: selectionResultSchema,
});

export const selectionAdd = defineCommand({
  ...selectionCommand,
  name: 'selection.add',
  title: 'Add to selection',
  description:
    "Append fixtures and/or group members to the caller's selection (already selected " +
    'fixtures keep their position). Ends any stepping.',
  input: selectionInput,
  output: selectionResultSchema,
});

export const selectionClear = defineCommand({
  ...selectionCommand,
  name: 'selection.clear',
  idempotent: true,
  title: 'Clear selection',
  description: "Clear the caller's selection.",
  input: z.object({}),
  output: selectionResultSchema,
});

export const selectionNext = defineCommand({
  ...selectionCommand,
  name: 'selection.next',
  title: 'Next fixture',
  description:
    'Step through the selection one fixture at a time, like a console. The first call remembers ' +
    'the current selection and narrows it to its first fixture; each further call selects the ' +
    'next fixture of the remembered set (wrapping around). `selection.set`, `selection.add` and ' +
    '`selection.clear` end stepping. The output reports the index and the size of the set.',
  input: z.object({}),
  output: selectionResultSchema,
});

export const selectionPrev = defineCommand({
  ...selectionCommand,
  name: 'selection.prev',
  title: 'Previous fixture',
  description:
    'Like `selection.next` but steps backwards (the first call narrows to the last fixture).',
  input: z.object({}),
  output: selectionResultSchema,
});

/** The result of a command that edits programmer values. */
export const programmerEditResultSchema = z.object({
  /** Fixtures that received the value. */
  applied: z.number().int().min(0),
  /** Fixtures skipped because they have no such attribute (e.g. Pan on a par). */
  skipped: z.array(fixtureIdSchema),
  mode: programmerModeSchema,
  /** Presets the change unlinked fixtures from (SPEC §4.6); their look is otherwise unchanged. */
  unlinked: z.array(presetUnlinkedSchema).optional(),
});

/** A value for `programmer.setAttribute`: any attribute value, or a relative change. */
export const programmerValueSchema = z.discriminatedUnion('kind', [
  ...attributeValueSchema.options,
  relativeValueSchema,
]);

export const programmerSetAttribute = defineCommand({
  ...programmerCommand,
  name: 'programmer.setAttribute',
  title: 'Set attribute',
  description:
    "Set one attribute on fixtures in the caller's programmer. `attribute` is an attribute key " +
    '(`Dimmer`, `Pan`, `ColorAdd_R.3` for cell 3, ...). `value` is a raw value (0..1), a ' +
    'capability, a color intent, a preset reference, or `{kind: "relative", delta}` which adds ' +
    'to the current raw value (the programmer value, else the blind target or live value, else ' +
    'the default) and clamps to 0..1. Fixtures that do not have the attribute are skipped. In ' +
    'live mode the value goes to the output; in blind mode it is only staged (see ' +
    '`programmer.setMode`).',
  input: z.object({
    fixtureIds: targetFixtures,
    attribute: attributeKeySchema,
    value: programmerValueSchema,
  }),
  output: programmerEditResultSchema,
});

export const programmerSetValues = defineCommand({
  ...programmerCommand,
  name: 'programmer.setValues',
  idempotent: true,
  title: 'Paste values into Live',
  description:
    "Merge a whole set of per-fixture values (and effects) into the caller's programmer in one " +
    'call, per attribute: what the UI does when values copied from a cue or from Live are ' +
    'pasted into Live. `values` is fixture id -> attribute key -> value (raw, capability, color ' +
    'intent or preset reference, as stored in cues); attributes a fixture does not have are ' +
    'skipped, and fixtures not named are untouched. `effects` are added (an effect with the ' +
    'same id replaces the one the programmer holds). In live mode the values go to the output; ' +
    'in blind mode they are only staged. `applied` counts the values written, `skipped` the ' +
    'fixtures that received none.',
  input: z.object({
    values: fixtureValuesSchema,
    effects: z.array(effectInstanceSchema).max(200).optional(),
  }),
  output: z.object({
    unlinked: z.array(presetUnlinkedSchema).optional(),
    /** Attribute values written. */
    applied: z.number().int().min(0),
    /** Fixtures that received nothing (unknown, or none of the attributes exist on them). */
    skipped: z.array(fixtureIdSchema),
    mode: programmerModeSchema,
  }),
});

export const programmerSetIntensity = defineCommand({
  ...programmerCommand,
  name: 'programmer.setIntensity',
  idempotent: true,
  title: 'Set intensity',
  description:
    "Set the intensity (Dimmer, 0..1) of fixtures in the caller's programmer. Shorthand for " +
    '`programmer.setAttribute` with `attribute: "Dimmer"`.',
  input: z.object({ fixtureIds: targetFixtures, level: normalizedSchema }),
  output: programmerEditResultSchema,
});

export const programmerSetColor = defineCommand({
  ...programmerCommand,
  name: 'programmer.setColor',
  idempotent: true,
  title: 'Set color',
  description:
    "Set a color on fixtures in the caller's programmer. The color is a linear RGB intent " +
    '(0..1, optional `whiteBoost`) that the color engine resolves per fixture (RGB, RGBW, ' +
    'CMY, color wheels...). Fixtures without color control are skipped.',
  input: z.object({ fixtureIds: targetFixtures, color: colorIntentSchema }),
  output: programmerEditResultSchema,
});

export const programmerApplyPreset = defineCommand({
  ...programmerCommand,
  name: 'programmer.applyPreset',
  idempotent: true,
  title: 'Apply preset',
  description:
    "Apply a preset to fixtures in the caller's programmer BY REFERENCE: the programmer holds " +
    'a reference to the preset (so recording it keeps the reference, SPEC §4.6). Only ' +
    'fixtures that have values in the preset (`byFixture`, or `byProfile` for their profile) ' +
    'are affected, except that an FX preset whose effects have no targets applies to every ' +
    'fixture given and runs those effects on them. ' +
    "Applying a preset replaces the programmer's own values for the attributes " +
    'the preset covers (and an earlier preset of the same category).',
  input: z.object({ presetId: presetIdSchema, fixtureIds: targetFixtures }),
  output: programmerEditResultSchema,
});

export const programmerHighlight = defineCommand({
  ...programmerCommand,
  name: 'programmer.highlight',
  idempotent: true,
  title: 'Highlight',
  description:
    'Highlight the selected fixtures on the output (output only, never recorded): intensity ' +
    "to the channel's `highlight` value (default full) and open white on color emitters. " +
    'Follows the selection while on. Only has an effect in live mode.',
  input: z.object({ on: z.boolean() }),
  output: z.object({ highlight: z.boolean() }),
});

export const programmerClear = defineCommand({
  ...programmerCommand,
  name: 'programmer.clear',
  idempotent: true,
  title: 'Clear Live',
  description:
    "Clear the caller's programmer values, effects and highlight (the selection, mode and blind " +
    'target stay). In live mode the programmer fades out over `fadeSec` (default 0).',
  input: z.object({ fadeSec: z.number().min(0).max(60).optional() }),
  output: z.object({ cleared: z.number().int().min(0) }),
});

export const programmerSetEffect = defineCommand({
  ...programmerCommand,
  name: 'programmer.setEffect',
  idempotent: true,
  title: 'Set Live effect',
  description:
    "Add an effect to the caller's programmer, or replace the one with the same `effect.id` " +
    '(SPEC §6): a waveform, position shape, color chase or spatial effect over `targets` ' +
    '(a group and/or fixtures). When `targets` is empty or missing the effect applies to the ' +
    "caller's current selection (CONFLICT when nothing is selected). In live mode it runs on " +
    'the output at once (tempo-mode rates follow the global tempo, see `tempo.set`); in blind ' +
    'mode it is only staged and previewed. Recording (`cue.record`) ' +
    "stores the programmer's effects. The output is the effect as stored, with its targets " +
    'filled in. `replaces` changes another effect that plays in the programmer, such as one a ' +
    'preset gives (`presetId:effectId`): it becomes a copy of its own, unlinked from the preset. ' +
    '`fixtureIds` changes it for those fixtures only; the rest keep it as it was.',
  input: z.object({
    effect: effectTemplateSchema,
    replaces: playingEffectIdSchema.optional(),
    fixtureIds: z.array(fixtureIdSchema).min(1).max(5000).optional(),
  }),
  output: z.object({
    effect: effectInstanceSchema,
    mode: programmerModeSchema,
    unlinked: z.array(presetUnlinkedSchema).optional(),
  }),
});

export const programmerRemoveEffect = defineCommand({
  ...programmerCommand,
  name: 'programmer.removeEffect',
  idempotent: true,
  title: 'Remove Live effect',
  description:
    "Remove one effect from the caller's programmer by its id (it fades out on the output over " +
    'its `fadeOutSec`). `removed` is false when the programmer had no such effect. The id of an ' +
    "effect a preset gives (`presetId:effectId`) unlinks the preset's effects and drops that " +
    'one. `fixtureIds` takes only those fixtures out of the effect.',
  input: z.object({
    effectId: playingEffectIdSchema,
    fixtureIds: z.array(fixtureIdSchema).min(1).max(5000).optional(),
  }),
  output: z.object({ removed: z.boolean(), unlinked: z.array(presetUnlinkedSchema).optional() }),
});

export const programmerClearEffects = defineCommand({
  ...programmerCommand,
  name: 'programmer.clearEffects',
  idempotent: true,
  title: 'Clear Live effects',
  description:
    "Remove every effect from the caller's programmer, keeping its values, selection and mode.",
  input: z.object({}),
  output: z.object({ cleared: z.number().int().min(0) }),
});

export const programmerSetMode = defineCommand({
  ...programmerCommand,
  name: 'programmer.setMode',
  idempotent: true,
  title: 'Set blind or live mode',
  description:
    "Switch the caller's programmer between `live` (values go to the output, needs " +
    '`programmer.live`) and `blind` (values are staged and previewed, never output). Switching to ' +
    'live publishes the staged values to the output at once; switching to blind takes them off ' +
    'the output. Only API tokens (AI assistants, scripts) can be blind: a signed-in person ' +
    'always edits live, or a cue.',
  input: z.object({ mode: programmerModeSchema }),
  output: z.object({ mode: programmerModeSchema }),
});

// ---- parked values ----------------------------------------------------------------------

const park = {
  category: 'patch',
  permission: 'patch.edit',
  undoable: false,
  liveOutput: true,
  showEdit: true,
} as const;

const parkedResult = z.object({
  venueId: venueIdSchema,
  /** All parked values of the venue after the change. */
  parked: fixtureValuesSchema,
});

export const fixturePark = defineCommand({
  ...park,
  name: 'fixture.park',
  idempotent: true,
  title: 'Park fixtures',
  description:
    'Park attribute values on fixtures (SPEC §5.1): they are pinned on the output above ' +
    'cuelists and the programmer (e.g. park a fixture at 0 while it is under repair). Values ' +
    'must be raw, capability or color values. Parked values belong to the venue and survive ' +
    'restarts. Attributes already parked on a fixture are replaced; others are kept. Not undoable.',
  input: z.object({ fixtureIds: fixtureIdList.min(1), values: attributeValuesSchema }),
  output: parkedResult,
});

export const fixtureUnpark = defineCommand({
  ...park,
  name: 'fixture.unpark',
  idempotent: true,
  title: 'Unpark fixtures',
  description:
    'Remove parked values: all of them from the given fixtures, or only some with ' +
    '`attributes`. Without `fixtureIds` every parked value of the venue is removed.',
  input: z.object({
    fixtureIds: fixtureIdList.min(1).optional(),
    attributes: z.array(attributeKeySchema).min(1).max(100).optional(),
  }),
  output: parkedResult,
});

export const programmerCommands = [
  selectionSet,
  selectionAdd,
  selectionClear,
  selectionNext,
  selectionPrev,
  programmerSetAttribute,
  programmerSetValues,
  programmerSetIntensity,
  programmerSetColor,
  programmerApplyPreset,
  programmerHighlight,
  programmerClear,
  programmerSetEffect,
  programmerRemoveEffect,
  programmerClearEffects,
  programmerSetMode,
  fixturePark,
  fixtureUnpark,
] as const;
