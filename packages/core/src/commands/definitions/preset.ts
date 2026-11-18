import { z } from 'zod';
import { defineCommand } from '../define.js';
import { presetIdSchema } from '../../ids.js';
import { fixtureValuesSchema, profileValuesSchema } from '../../schemas/attribute-value.js';
import { nameSchema } from '../../schemas/common.js';
import { presetCategorySchema, presetSchema, presetScopeSchema } from '../../schemas/preset.js';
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
    '<number>" (an overwrite keeps its name). `scope` defaults to "venue" for Position presets ' +
    'and "show" for everything else.',
  input: z.object({
    category: presetCategorySchema,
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

export const presetCommands = [presetRecord, presetUpdate, presetDelete] as const;
