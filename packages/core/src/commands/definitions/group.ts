import { z } from 'zod';
import { defineCommand } from '../define.js';
import { fixtureIdSchema, groupIdSchema } from '../../ids.js';
import { hexColorSchema, nameSchema } from '../../schemas/common.js';
import {
  groupMemberSchema,
  groupPlanIconSchema,
  groupSchema,
  uniqueMembers,
} from '../../schemas/group.js';

// Groups live in the venue (they follow the rig) and are edited with `program.edit`. Numbers are
// unique per venue. Member order is meaningful (effects spread phase across the resolved
// fixtures). A group may list other groups; a loop is refused. Where a group's icon sits on the
// 2D plan is a layout change like moving a fixture, so the icon commands need `patch.edit`.

const MAX_MEMBERS = 2000;

const orderedFixtureIds = z
  .array(fixtureIdSchema)
  .max(MAX_MEMBERS)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'fixtureIds must be unique' });

const orderedMembers = z
  .array(groupMemberSchema)
  .max(MAX_MEMBERS)
  .refine(uniqueMembers, { message: 'members must be unique' });

const groupNumber = z.number().int().min(1).max(999_999);

const programming = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
} as const;

const MEMBERS_HELP =
  '`members` is the ordered list of `{ fixtureId }` and `{ groupId }` entries (a group can hold ' +
  'other groups, never itself, directly or through another group; selecting it selects every ' +
  'fixture inside, depth first in member order, each once). `fixtureIds` is a shorthand for a ' +
  'list of fixtures only. Give one of the two (VALIDATION otherwise).';

export const groupCreate = defineCommand({
  ...programming,
  name: 'group.create',
  title: 'Create group',
  description:
    "Create a group in the open show's venue. " +
    MEMBERS_HELP +
    ' Effect phase follows the resolved order. `number` defaults to the lowest unused group ' +
    'number; `name` defaults to "Group <number>". Numbers are unique per venue (CONFLICT).',
  input: z.object({
    name: nameSchema.optional(),
    number: groupNumber.optional(),
    fixtureIds: orderedFixtureIds.optional(),
    members: orderedMembers.optional(),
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
    'Rename a group, change its number or color, or replace its ordered members. ' +
    MEMBERS_HELP +
    ' Only the given fields change; `color: null` clears the color. A member that would make a ' +
    'loop is refused (VALIDATION).',
  input: z.object({
    groupId: groupIdSchema,
    name: nameSchema.optional(),
    number: groupNumber.optional(),
    color: hexColorSchema.nullable().optional(),
    fixtureIds: orderedFixtureIds.optional(),
    members: orderedMembers.optional(),
  }),
  output: groupSchema,
});

export const groupDelete = defineCommand({
  ...programming,
  name: 'group.delete',
  destructive: true,
  title: 'Delete group',
  description:
    'Delete a group. Fixtures are not affected. Groups that listed it as a member simply ' +
    'lose that member (they are not deleted).',
  input: z.object({ groupId: groupIdSchema }),
  output: z.object({ groupId: groupIdSchema, deleted: z.literal(true) }),
});

export const groupDuplicate = defineCommand({
  ...programming,
  name: 'group.duplicate',
  title: 'Duplicate group',
  description:
    'Copy a group (same members, in the same order, and color) into the lowest free group ' +
    'number. The copy is named "<name> copy" unless `name` is given and is not shown on the 2D ' +
    'plan, whatever the original does.',
  input: z.object({ groupId: groupIdSchema, name: nameSchema.optional() }),
  output: groupSchema,
});

export const groupRecord = defineCommand({
  ...programming,
  name: 'group.record',
  title: 'Record group',
  description:
    'Create or overwrite a group from a list of fixtures (the UI passes the current selection). ' +
    "Give `groupId` or `number` to overwrite that group's membership (a `number` that is not " +
    'used creates a group with it); give neither to create a group with the lowest free number. ' +
    'Overwriting replaces all members (nested groups too) and keeps the plan icon. `name` and ' +
    '`color` are optional and keep the existing values when overwriting.',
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

const MAX_ICONS = 500;

const iconMove = z.object({
  groupId: groupIdSchema,
  x: groupPlanIconSchema.shape.x,
  y: groupPlanIconSchema.shape.y,
});

export const groupIconPlace = defineCommand({
  name: 'group.iconPlace',
  idempotent: true,
  title: 'Show group on plan',
  description:
    "Show a group as an icon on the 2D plan at `x`, `y` (plan meters, the icon's center), or move " +
    'it there when it is already shown. The icon draws the group name and color; moving it never ' +
    'moves the fixtures. Layout change, so it needs `patch.edit`.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: iconMove,
  output: groupSchema,
});

export const groupIconMove = defineCommand({
  name: 'group.iconMove',
  idempotent: true,
  title: 'Move group icons',
  description:
    'Move group icons already on the plan to new positions (plan meters): the way to drag one or ' +
    'several icons. Consecutive moves of the same icons by the same actor within about a second ' +
    'become one undo step. Fails (NOT_FOUND) without moving anything if a group is unknown or has ' +
    'no icon on the plan.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ moves: z.array(iconMove).min(1).max(MAX_ICONS) }),
  output: z.object({ groupIds: z.array(groupIdSchema) }),
});

export const groupIconRemove = defineCommand({
  name: 'group.iconRemove',
  idempotent: true,
  title: 'Remove group icons from plan',
  description:
    'Take groups off the 2D plan. The groups and their fixtures stay; groups that are not on ' +
    'the plan are ignored. Fails (NOT_FOUND) if a group is unknown.',
  category: 'venue',
  permission: 'patch.edit',
  undoable: true,
  input: z.object({ groupIds: z.array(groupIdSchema).min(1).max(MAX_ICONS) }),
  output: z.object({ groupIds: z.array(groupIdSchema) }),
});

export const groupCommands = [
  groupCreate,
  groupUpdate,
  groupDelete,
  groupDuplicate,
  groupRecord,
  groupIconPlace,
  groupIconMove,
  groupIconRemove,
] as const;
