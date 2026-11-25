import { z } from 'zod';
import { defineCommand } from '../define.js';
import { fixtureIdSchema, fixtureModeIdSchema, fixtureProfileIdSchema } from '../../ids.js';
import { dmxAddressSchema, nameSchema, universeSchema, vec3Schema } from '../../schemas/common.js';
import { dimmerCurveSchema, fixtureSchema, patchSchema } from '../../schemas/fixture.js';

// Fixture commands edit the rig of the open show's venue (permission `patch.edit`, Admin by
// default). Every bulk command is atomic: if any item is rejected nothing changes.
//
// Patch rules, shared by all of them:
//  - fixture numbers are unique (CONFLICT);
//  - address + footprint must fit within 1..512 (CONFLICT);
//  - overlaps with other fixtures are rejected (CONFLICT, listing them) unless `allowOverlap`
//    is set: patching identical fixtures on the same address on purpose is a real practice;
//  - non-fatal findings (a universe without output, ...) come back as `warnings`.

const MAX_BULK = 1000;

const fixtureIds = z.array(fixtureIdSchema).min(1).max(MAX_BULK);
const tagSchema = z.string().min(1).max(50);
const allowOverlap = z
  .boolean()
  .default(false)
  .describe('Accept overlaps with other fixtures (intentional double-patching).');

const fixturesResult = z.object({
  fixtures: z.array(fixtureSchema),
  warnings: z.array(z.string()),
});

const partialVec3 = z.object({
  x: z.number().optional(),
  y: z.number().optional(),
  z: z.number().optional(),
});

export const fixtureAdd = defineCommand({
  name: 'fixture.add',
  title: 'Add fixtures',
  description:
    'Create `count` fixtures of a venue profile mode. Numbers start at `startNumber` (default: ' +
    'highest existing number + 1). `name` is a template: `{n}` is the fixture number and `{i}` ' +
    'the 1-based index in this batch (default "<profile short name> {n}"). With `universe` ' +
    'and `startAddress` the fixtures are patched one after another by footprint (continuing in ' +
    'the next universe when one is full, unless `wrapUniverses` is false); without them they ' +
    'are left unpatched. `position` is the first fixture and `spacing` the step between ' +
    'fixtures, in meters.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z
    .object({
      profileId: fixtureProfileIdSchema,
      modeId: fixtureModeIdSchema,
      count: z.number().int().min(1).max(512).default(1),
      startNumber: z.number().int().min(1).optional(),
      numberStep: z.number().int().min(1).max(1000).default(1),
      name: nameSchema.optional(),
      universe: universeSchema.optional(),
      startAddress: dmxAddressSchema.optional(),
      /** Unused addresses between consecutive fixtures (e.g. to leave room for a later mode). */
      addressGap: z.number().int().min(0).max(511).default(0),
      wrapUniverses: z.boolean().default(true),
      position: vec3Schema.optional(),
      spacing: vec3Schema.optional(),
      rotation: vec3Schema.optional(),
      tags: z.array(tagSchema).optional(),
      notes: z.string().max(2000).optional(),
      allowOverlap,
    })
    .refine((v) => (v.universe === undefined) === (v.startAddress === undefined), {
      message:
        'universe and startAddress must be given together (or both omitted to leave unpatched)',
      path: ['startAddress'],
    }),
  output: fixturesResult,
});

/** Fields `fixture.update` can change on a fixture. */
export const fixtureChangesShape = {
  name: nameSchema.optional(),
  number: z.number().int().min(1).optional(),
  /** Another mode of the same profile; footprint and patch are re-validated. */
  modeId: fixtureModeIdSchema.optional(),
  /**
   * Where the fixture is patched; `null` unpatches it. Lets one call change the mode and the
   * address together (the Fixture Details panel saves everything it staged as one undo step).
   */
  patch: patchSchema.nullable().optional(),
  invertPan: z.boolean().optional(),
  invertTilt: z.boolean().optional(),
  swapPanTilt: z.boolean().optional(),
  panOffsetDeg: z.number().optional(),
  tiltOffsetDeg: z.number().optional(),
  dimmerCurve: dimmerCurveSchema.optional(),
  /** `null` clears the notes. */
  notes: z.string().max(2000).nullable().optional(),
  /** `null` (or an empty list) clears the tags. */
  tags: z.array(tagSchema).nullable().optional(),
};

export const fixtureUpdate = defineCommand({
  name: 'fixture.update',
  idempotent: true,
  title: 'Update fixtures',
  description:
    'Bulk partial update: each entry names a fixture and the fields to change (name, number, ' +
    'mode, patch (universe/address, or null to unpatch), pan/tilt inversion, offsets, dimmer ' +
    'curve, notes, tags). Numbers are checked against the final state, so two fixtures can swap numbers in one call. Changing the mode ' +
    're-validates the footprint against the current patch; a changed patch or mode is checked ' +
    'against the other fixtures (overlap, past 512) unless `allowOverlap`.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({
    updates: z
      .array(z.object({ id: fixtureIdSchema, ...fixtureChangesShape }))
      .min(1)
      .max(MAX_BULK),
    allowOverlap,
  }),
  output: fixturesResult,
});

const assignment = z.object({
  id: fixtureIdSchema,
  universe: universeSchema,
  address: dmxAddressSchema,
});

export const fixturePatch = defineCommand({
  name: 'fixture.patch',
  idempotent: true,
  title: 'Patch fixtures',
  description:
    'Set universe and address for fixtures. Either `assignments` (explicit universe/address ' +
    'per fixture) or `sequential` (an ordered list of fixture ids patched one after another by ' +
    'footprint from a start universe and address, continuing in the next universe when one is ' +
    'full unless `wrapUniverses` is false). Exactly one of the two.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z
    .object({
      assignments: z.array(assignment).min(1).max(MAX_BULK).optional(),
      sequential: z
        .object({
          ids: fixtureIds,
          universe: universeSchema,
          address: dmxAddressSchema,
          gap: z.number().int().min(0).max(511).default(0),
          wrapUniverses: z.boolean().default(true),
        })
        .optional(),
      allowOverlap,
    })
    .refine((v) => (v.assignments === undefined) !== (v.sequential === undefined), {
      message: 'give exactly one of assignments or sequential',
      path: ['assignments'],
    }),
  output: fixturesResult,
});

export const fixtureUnpatch = defineCommand({
  name: 'fixture.unpatch',
  destructive: true,
  title: 'Unpatch fixtures',
  description: 'Remove the universe/address of fixtures. They keep their number and position.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ ids: fixtureIds }),
  output: fixturesResult,
});

export const fixtureMove = defineCommand({
  name: 'fixture.move',
  idempotent: true,
  title: 'Move fixtures',
  description:
    'Set fixture positions (meters, z = height) and/or rotations (degrees). Vectors are ' +
    'partial: only the given axes change. Built for dragging in the 2D plan, so it is cheap ' +
    'and returns only the ids; consecutive moves of the same fixtures by the same actor within ' +
    'about a second become one undo step.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({
    moves: z
      .array(
        z.object({
          id: fixtureIdSchema,
          position: partialVec3.optional(),
          rotation: partialVec3.optional(),
        }),
      )
      .min(1)
      .max(MAX_BULK),
  }),
  output: z.object({ ids: z.array(fixtureIdSchema) }),
});

export const fixtureDelete = defineCommand({
  name: 'fixture.delete',
  destructive: true,
  title: 'Delete fixtures',
  description:
    'Delete fixtures from the venue. Fails (NOT_FOUND) without deleting anything if any id is unknown.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ ids: fixtureIds }),
  output: z.object({ ids: z.array(fixtureIdSchema) }),
});

export const fixtureRenumber = defineCommand({
  name: 'fixture.renumber',
  idempotent: true,
  title: 'Renumber fixtures',
  description:
    'Give an ordered list of fixtures consecutive numbers: the first gets `start`, the next ' +
    '`start + step`, and so on. Checked against the final state, so renumbering a block onto ' +
    'its own numbers works.',
  category: 'patch',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({
    ids: fixtureIds,
    start: z.number().int().min(1),
    step: z.number().int().min(1).max(1000).default(1),
  }),
  output: z.object({ fixtures: z.array(fixtureSchema) }),
});

export const fixtureCommands = [
  fixtureAdd,
  fixtureUpdate,
  fixturePatch,
  fixtureUnpatch,
  fixtureMove,
  fixtureDelete,
  fixtureRenumber,
] as const;
