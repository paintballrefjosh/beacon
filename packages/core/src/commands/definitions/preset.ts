import { z } from 'zod';
import { defineCommand } from '../define.js';
import { presetIdSchema } from '../../ids.js';
import { fixtureValuesSchema, profileValuesSchema } from '../../schemas/attribute-value.js';
import { nameSchema } from '../../schemas/common.js';
import {
  presetCategoryIdSchema,
  presetCategorySchema,
  presetSchema,
  presetScopeSchema,
} from '../../schemas/preset.js';
import { presetFamilySchema } from '../../schemas/preset-family.js';
import { fixtureValuesPatchSchema, profileValuesPatchSchema } from '../values-patch.js';

// Presets (palettes, SPEC §4.6). Venue presets live in the venue (focus, house looks) and show
// presets in the show; numbers are unique within category + scope. Cues reference presets by id
// (`{kind: 'preset', presetId}`); deleting a preset leaves such references dangling (the
// compiler reports them) unless `preset.delete` is called with `mode: 'unlink'`.

const presetNumber = z.number().int().min(1).max(999_999);

const programming = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

/** The values a preset carries. Preset values are plain values: they cannot reference presets. */
export const presetValuesInputSchema = z.object({
  byFixture: fixtureValuesSchema.optional(),
  byProfile: profileValuesSchema.optional(),
});

export const presetRecord = defineCommand({
  ...programming,
  name: 'preset.record',
  title: 'Record preset',
  description:
    'Create a preset, or overwrite the one with the same `number` in the same category and ' +
    'scope. `values.byFixture` is fixture id -> attribute -> value; `values.byProfile` is the ' +
    'per-profile fallback. By default the values replace the existing ones; with `merge` they ' +
    'are merged into them (attributes given replace, others are kept). `number` defaults to ' +
    'the lowest unused number in the category and scope; `name` defaults to "<category> ' +
    '<number>" (an overwrite keeps its name). `category` is a preset category id (see ' +
    '`presetCategory.*`; the built-in ones are Intensity, Position, Color, Beam and All). ' +
    '`scope` defaults to "venue" for the Position category and "show" for everything else; ' +
    'custom categories only hold show presets.',
  input: z.object({
    category: presetCategoryIdSchema,
    scope: presetScopeSchema.optional(),
    number: presetNumber.optional(),
    name: nameSchema.optional(),
    values: presetValuesInputSchema.default({}),
    merge: z.boolean().default(false),
  }),
  output: z.object({ preset: presetSchema, created: z.boolean() }),
});

export const presetUpdate = defineCommand({
  ...programming,
  name: 'preset.update',
  idempotent: true,
  title: 'Update preset',
  description:
    'Rename a preset, renumber it (unique within its category and scope), and/or patch its ' +
    'values. In `values.byFixture` / `values.byProfile`, `remove` is applied first (a fixture ' +
    "or profile's whole entry, or one attribute of it) and then `set` is merged in per " +
    'attribute. Cues that reference the preset pick the change up.',
  input: z.object({
    presetId: presetIdSchema,
    name: nameSchema.optional(),
    number: presetNumber.optional(),
    values: z
      .object({
        byFixture: fixtureValuesPatchSchema.optional(),
        byProfile: profileValuesPatchSchema.optional(),
      })
      .optional(),
  }),
  output: presetSchema,
});

export const presetDuplicate = defineCommand({
  ...programming,
  name: 'preset.duplicate',
  title: 'Duplicate preset',
  description:
    'Copy a preset (values and effects) into the next free number of its category and scope. ' +
    'The copy is named "<name> copy" unless `name` is given.',
  input: z.object({ presetId: presetIdSchema, name: nameSchema.optional() }),
  output: presetSchema,
});

/** How many cue values reference a preset in the open show. */
export const presetReferencesSchema = z.object({
  /** Distinct cues that reference it. */
  cues: z.number().int().min(0),
  /** Distinct cuelists those cues belong to. */
  cuelists: z.number().int().min(0),
  /** Individual fixture/attribute entries that reference it. */
  entries: z.number().int().min(0),
});

export const presetDelete = defineCommand({
  ...programming,
  name: 'preset.delete',
  destructive: true,
  title: 'Delete preset',
  description:
    'Delete a preset. `mode: "plain"` (default) leaves cue references dangling: they stay in ' +
    'the cues and the playback compiler reports them. `mode: "unlink"` first replaces every ' +
    "reference in the open show's cues by the values the preset gave the fixture (an entry " +
    'the preset had no value for is dropped). The result reports how many cues referenced the ' +
    'preset in the open show; other shows that share a venue preset are not scanned.',
  input: z.object({
    presetId: presetIdSchema,
    mode: z.enum(['plain', 'unlink']).default('plain'),
  }),
  output: z.object({
    presetId: presetIdSchema,
    deleted: z.literal(true),
    mode: z.enum(['plain', 'unlink']),
    references: presetReferencesSchema,
  }),
});

// ---- preset categories --------------------------------------------------------------------

// Categories are the pools of the Presets panel. They belong to the show; every show starts with
// the six built-in ones (Intensity, Position, Color, Beam, All, Effects). A category's `families` are the
// value types a record into it captures by default (the record dialog pre-ticks them). Managing
// categories needs `show.manage` (the admin role); recording and using presets keeps needing only
// `program.edit`.

const management = {
  category: 'show',
  permission: 'show.manage',
  undoable: true,
} as const;

const categoryFamilies = z
  .array(presetFamilySchema)
  .min(1)
  .describe('Attribute families the category records by default (any combination).');

export const presetCategoryCreate = defineCommand({
  ...management,
  name: 'presetCategory.create',
  title: 'Create preset category',
  description:
    'Add a preset category (a pool in the Presets panel) after the existing ones. `families` ' +
    'are the value types a record into it captures by default: Intensity, Color, Position, ' +
    'Beam, Other (everything else) and Effects (the effects running on the recorded fixtures: ' +
    'an FX preset). Presets in a custom category are show presets.',
  input: z.object({ name: nameSchema, families: categoryFamilies }),
  output: presetCategorySchema,
});

export const presetCategoryUpdate = defineCommand({
  ...management,
  name: 'presetCategory.update',
  idempotent: true,
  title: 'Update preset category',
  description:
    'Rename a preset category and/or change its default families. Existing presets keep the ' +
    'values they hold; the families only decide what a future record captures by default.',
  input: z.object({
    categoryId: presetCategoryIdSchema,
    name: nameSchema.optional(),
    families: categoryFamilies.optional(),
  }),
  output: presetCategorySchema,
});

export const presetCategoryReorder = defineCommand({
  ...management,
  name: 'presetCategory.reorder',
  idempotent: true,
  title: 'Reorder preset categories',
  description: 'Set the order of the preset categories. `categoryIds` lists every category once.',
  input: z.object({ categoryIds: z.array(presetCategoryIdSchema).min(1) }),
  output: z.array(presetCategorySchema),
});

export const presetCategoryDelete = defineCommand({
  ...management,
  name: 'presetCategory.delete',
  destructive: true,
  title: 'Delete preset category',
  description:
    'Delete a preset category. An empty one is simply removed. When it holds presets, ' +
    '`moveTo` (another category) is required: its presets move there and are renumbered if ' +
    'their number is taken, so cue references stay intact. Presets are never deleted by this ' +
    'command. Venue presets (only the built-in categories have them) can only move to a ' +
    'built-in category.',
  input: z.object({
    categoryId: presetCategoryIdSchema,
    moveTo: presetCategoryIdSchema.optional(),
  }),
  output: z.object({
    categoryId: presetCategoryIdSchema,
    deleted: z.literal(true),
    moved: z.number().int().min(0),
    movedTo: presetCategoryIdSchema.optional(),
  }),
});

export const presetCategoryCommands = [
  presetCategoryCreate,
  presetCategoryUpdate,
  presetCategoryReorder,
  presetCategoryDelete,
] as const;

export const presetCommands = [
  presetRecord,
  presetUpdate,
  presetDelete,
  presetDuplicate,
  ...presetCategoryCommands,
] as const;
