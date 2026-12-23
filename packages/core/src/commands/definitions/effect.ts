import { z } from 'zod';
import { defineCommand } from '../define.js';
import { effectIdSchema } from '../../ids.js';
import { nameSchema } from '../../schemas/common.js';
import {
  effectRateSchema,
  effectTemplateDraftSchema,
  effectTemplateSchema,
} from '../../schemas/effect.js';

// The effect library (SPEC §9.2 "Effects"): show-level effect templates, kept in the show next
// to its presets. A template is an effect (SPEC §6) whose `targets` may be empty: applying it
// (`programmer.setEffect` with the template's fields) fills them from the selection. Cues store
// their own copies of effects, so editing or deleting a template never changes a cue.

const library = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

const fields = effectTemplateSchema.shape;

/**
 * `effect.update` patch: any subset of the template fields. Optional fields are cleared with
 * `null`; `targets`, `phase` and `grouping` replace the whole object.
 */
export const effectPatchSchema = z
  .object({
    name: nameSchema,
    targets: fields.targets,
    kind: fields.kind,
    attributes: fields.attributes,
    waveform: fields.waveform.unwrap().nullable(),
    shape: fields.shape.unwrap().nullable(),
    colors: fields.colors.unwrap().nullable(),
    rate: effectRateSchema,
    size: fields.size,
    offset: fields.offset.unwrap(),
    mode: fields.mode.unwrap(),
    phase: fields.phase.unwrap(),
    grouping: fields.grouping.unwrap(),
    overlap: fields.overlap.unwrap().nullable(),
    duty: fields.duty.unwrap().nullable(),
    fadeInSec: fields.fadeInSec.unwrap().nullable(),
    fadeOutSec: fields.fadeOutSec.unwrap().nullable(),
    spatial: fields.spatial.unwrap().nullable(),
  })
  .partial();
export type EffectPatch = z.infer<typeof effectPatchSchema>;

export const effectCreate = defineCommand({
  ...library,
  name: 'effect.create',
  title: 'Create effect template',
  description:
    'Add an effect template to the effect library of the open show. `effect` is an effect ' +
    '(SPEC §6: kind, attributes, rate, size, phase spread, grouping, colors for chases...) ' +
    'whose `targets` may be empty, and whose `id` the server assigns unless you give a free ' +
    "one; `name` overrides the effect's own name. Applying a template is `programmer.setEffect` " +
    "with the template's fields (targets default to the selection).",
  input: z.object({ effect: effectTemplateDraftSchema, name: nameSchema.optional() }),
  output: effectTemplateSchema,
});

export const effectUpdate = defineCommand({
  ...library,
  name: 'effect.update',
  idempotent: true,
  title: 'Update effect template',
  description:
    'Change fields of an effect template: only the fields in `patch` change (`phase`, ' +
    '`grouping` and `targets` are replaced as a whole; optional fields such as `duty` or ' +
    '`spatial` are cleared with `null`). The result must still be a valid effect for its ' +
    'kind. Cues that were recorded from the template keep their own copy.',
  input: z.object({ effectId: effectIdSchema, patch: effectPatchSchema }),
  output: effectTemplateSchema,
});

export const effectDelete = defineCommand({
  ...library,
  name: 'effect.delete',
  destructive: true,
  title: 'Delete effect template',
  description:
    'Delete an effect template from the library. Effects already in cues or the programmer are ' +
    'copies and keep running.',
  input: z.object({ effectId: effectIdSchema }),
  output: z.object({ effectId: effectIdSchema, deleted: z.literal(true) }),
});

export const effectCommands = [effectCreate, effectUpdate, effectDelete] as const;
