import { z } from 'zod';
import { defineCommand } from '../define.js';
import { fixtureIdSchema, groupIdSchema } from '../../ids.js';
import { hexColorSchema, nameSchema } from '../../schemas/common.js';
import { groupSchema } from '../../schemas/group.js';

// Groups live in the venue (they follow the rig) and are edited with `program.edit`. Numbers are
// unique per venue. Fixture order is meaningful (effects spread phase across it).

const MAX_MEMBERS = 2000;

const orderedFixtureIds = z
  .array(fixtureIdSchema)
  .max(MAX_MEMBERS)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'fixtureIds must be unique' });

const groupNumber = z.number().int().min(1).max(999_999);

const programming = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

export const groupCreate = defineCommand({
  ...programming,
  name: 'group.create',
  title: 'Create group',
  description:
    "Create a group of fixtures in the open show's venue. `fixtureIds` is ordered (effect phase " +
    'follows it). `number` defaults to the lowest unused group number; `name` defaults to ' +
    '"Group <number>". Numbers are unique per venue (CONFLICT).',
  input: z.object({
    name: nameSchema.optional(),
    number: groupNumber.optional(),
    fixtureIds: orderedFixtureIds.default([]),
    color: hexColorSchema.optional(),
  }),
  output: groupSchema,
});

export const groupUpdate = defineCommand({
  ...programming,
  name: 'group.update',
  idempotent: true,
  title: 'Update group',
  description:
    'Rename a group, change its number or colour, or replace its ordered fixture list. Only ' +
    'the given fields change; `color: null` clears the colour.',
  input: z.object({
    groupId: groupIdSchema,
    name: nameSchema.optional(),
    number: groupNumber.optional(),
    color: hexColorSchema.nullable().optional(),
    fixtureIds: orderedFixtureIds.optional(),
  }),
  output: groupSchema,
});

export const groupDelete = defineCommand({
  ...programming,
  name: 'group.delete',
  destructive: true,
  title: 'Delete group',
  description: 'Delete a group. Fixtures are not affected.',
  input: z.object({ groupId: groupIdSchema }),
  output: z.object({ groupId: groupIdSchema, deleted: z.literal(true) }),
});

export const groupRecord = defineCommand({
  ...programming,
  name: 'group.record',
  title: 'Record group',
  description:
    'Create or overwrite a group from a list of fixtures (the UI passes the current selection). ' +
    "Give `groupId` or `number` to overwrite that group's membership (a `number` that is not " +
    'used creates a group with it); give neither to create a group with the lowest free number. ' +
    '`name` and `color` are optional and keep the existing values when overwriting.',
  input: z
    .object({
      groupId: groupIdSchema.optional(),
      number: groupNumber.optional(),
      fixtureIds: orderedFixtureIds.refine((ids) => ids.length > 0, {
        message: 'a recorded group needs at least one fixture',
      }),
      name: nameSchema.optional(),
      color: hexColorSchema.optional(),
    })
    .refine((v) => v.groupId === undefined || v.number === undefined, {
      message: 'give groupId or number, not both',
      path: ['number'],
    }),
  output: z.object({ group: groupSchema, created: z.boolean() }),
});

export const groupCommands = [groupCreate, groupUpdate, groupDelete, groupRecord] as const;
