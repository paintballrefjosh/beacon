import { z } from 'zod';
import { fixtureIdSchema, groupIdSchema } from '../ids.js';
import { hexColorSchema, nameSchema } from './common.js';

/**
 * One entry of a group's ordered member list: a fixture, or another group (nested groups,
 * SPEC §4.4). Selecting the group selects every fixture inside, depth first, in member order.
 */
export const groupMemberSchema = z.union([
  z.strictObject({ fixtureId: fixtureIdSchema }),
  z.strictObject({ groupId: groupIdSchema }),
]);
export type GroupMember = z.infer<typeof groupMemberSchema>;

/** Where a group's icon sits on the 2D plan: plan coordinates in meters (its center). */
export const groupPlanIconSchema = z.strictObject({
  x: z.number().finite().min(-10_000).max(10_000),
  y: z.number().finite().min(-10_000).max(10_000),
});
export type GroupPlanIcon = z.infer<typeof groupPlanIconSchema>;

const memberKey = (member: GroupMember): string =>
  'fixtureId' in member ? `f:${member.fixtureId}` : `g:${member.groupId}`;

/** True when no fixture or group is listed twice. */
export function uniqueMembers(members: readonly GroupMember[]): boolean {
  return new Set(members.map(memberKey)).size === members.length;
}

export const groupMembersSchema = z
  .array(groupMemberSchema)
  .refine(uniqueMembers, { message: 'members must be unique' });

/**
 * An ordered set of fixtures and/or other groups. The order of the resolved fixtures drives
 * effect phase spread (SPEC §4.4). `planIcon` places the group on the 2D plan.
 */
export const groupSchema = z.object({
  id: groupIdSchema,
  number: z.number().int().min(1),
  name: nameSchema,
  color: hexColorSchema.optional(),
  members: groupMembersSchema,
  planIcon: groupPlanIconSchema.optional(),
});
export type Group = z.infer<typeof groupSchema>;

/**
 * Upgrade a stored group document. Before nesting a group held `fixtureIds: string[]`; it is
 * now `members: [{ fixtureId }, ...]` in the same order.
 */
export function upgradeGroupDoc(doc: unknown): unknown {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return doc;
  const old = doc as Record<string, unknown>;
  if (!('fixtureIds' in old)) return doc;
  const { fixtureIds, ...rest } = old;
  if ('members' in rest) return rest;
  return {
    ...rest,
    members: Array.isArray(fixtureIds)
      ? fixtureIds.map((fixtureId: unknown) => ({ fixtureId }))
      : [],
  };
}

/** Reads a group document of any age (a venue file, an export, an old undo entry). */
export const storedGroupSchema = z.preprocess(upgradeGroupDoc, groupSchema);
