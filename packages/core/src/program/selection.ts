import type { Group, GroupMember } from '../schemas/index.js';

/** What the group helpers need from a group: just its ordered members. */
type GroupLike = Pick<Group, 'members'>;
export type GroupLookup = ReadonlyMap<string, GroupLike> | readonly (GroupLike & { id: string })[];

function lookupOf(groups: GroupLookup): ReadonlyMap<string, GroupLike> {
  return groups instanceof Map
    ? (groups as ReadonlyMap<string, GroupLike>)
    : new Map((groups as readonly (GroupLike & { id: string })[]).map((g) => [g.id as string, g]));
}

/** The fixture ids a group lists directly, in order (nested groups are not expanded). */
export function directFixtureIds(group: GroupLike): string[] {
  const out: string[] = [];
  for (const member of group.members) if ('fixtureId' in member) out.push(member.fixtureId);
  return out;
}

/** The groups a group lists directly, in order. */
export function childGroupIds(group: GroupLike): string[] {
  const out: string[] = [];
  for (const member of group.members) if ('groupId' in member) out.push(member.groupId);
  return out;
}

/**
 * Walk a group depth first in member order, calling `add` for every fixture. A group that was
 * already walked is skipped, which both removes duplicates and stops a cycle (the commands
 * refuse them, but old or imported data could hold one) from looping.
 */
function walk(
  groupId: string,
  lookup: ReadonlyMap<string, GroupLike>,
  walked: Set<string>,
  add: (fixtureId: string) => void,
): void {
  if (walked.has(groupId)) return;
  walked.add(groupId);
  const group = lookup.get(groupId);
  if (!group) return;
  for (const member of group.members as readonly GroupMember[]) {
    if ('fixtureId' in member) add(member.fixtureId);
    else walk(member.groupId, lookup, walked, add);
  }
}

/**
 * The fixtures of a group, with nested groups expanded: depth first in member order, no
 * duplicates (the first occurrence wins), safe against cycles. An unknown group gives `[]`.
 * With `knownFixtures`, ids that are not in the set are dropped.
 */
export function resolveGroupFixtures(
  groupId: string,
  groups: GroupLookup,
  knownFixtures?: ReadonlySet<string>,
): string[] {
  const lookup = lookupOf(groups);
  if (!lookup.has(groupId)) return [];
  return expandSelection([groupId], lookup, knownFixtures);
}

/** Every group below `groupId` (children, their children, ...), without the group itself. */
export function groupDescendantIds(groupId: string, groups: GroupLookup): Set<string> {
  const lookup = lookupOf(groups);
  const found = new Set<string>();
  const visit = (id: string): void => {
    const group = lookup.get(id);
    if (!group) return;
    for (const child of childGroupIds(group)) {
      if (found.has(child)) continue;
      found.add(child);
      visit(child);
    }
  };
  visit(groupId);
  found.delete(groupId);
  return found;
}

/**
 * Could `groupId` list `childId` as a member without making a loop? False when they are the
 * same group or `childId` already contains `groupId`, directly or deeper.
 */
export function canNestGroup(groupId: string, childId: string, groups: GroupLookup): boolean {
  if (groupId === childId) return false;
  return !groupDescendantIds(childId, groups).has(groupId);
}

/**
 * Expand a selection of group ids and/or fixture ids into ordered, de-duplicated fixture ids.
 * An id that names a group is replaced by the group's resolved fixtures (nested groups expanded
 * depth first in member order); any other id is kept as a fixture id. First occurrence wins, so
 * order is preserved. With `knownFixtures`, ids that are not in the set are dropped.
 */
export function expandSelection(
  selection: readonly string[],
  groups: GroupLookup,
  knownFixtures?: ReadonlySet<string>,
): string[] {
  const lookup = lookupOf(groups);
  const seen = new Set<string>();
  const walked = new Set<string>();
  const out: string[] = [];
  const add = (id: string) => {
    if (seen.has(id) || (knownFixtures && !knownFixtures.has(id))) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of selection) {
    if (lookup.has(id)) walk(id, lookup, walked, add);
    else add(id);
  }
  return out;
}
