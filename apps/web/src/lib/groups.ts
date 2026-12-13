import { canNestGroup, childGroupIds, directFixtureIds, resolveGroupFixtures } from '@beacon/core';
import type { Group, GroupMember } from '@beacon/core';

/**
 * Helpers for nested groups (SPEC §4.4) that the Groups panel, the plan icons and the fixture
 * right-click menu share. They are pure, so the rules are tested without a panel.
 */

/** A group's fixtures that still exist, nested groups expanded, in selection order. */
export function groupFixtures(
  group: Pick<Group, 'id'>,
  groups: readonly Group[],
  existing?: ReadonlySet<string> | null,
): string[] {
  return resolveGroupFixtures(group.id, groups, existing ?? undefined);
}

/** How many groups a group lists directly ("contains N groups"). */
export function nestedGroupCount(group: Group): number {
  return childGroupIds(group).length;
}

/** The groups `group` could list as a new member: no loop, and not listed already. */
export function nestableGroups(group: Group, groups: readonly Group[]): Group[] {
  const listed = new Set(childGroupIds(group));
  return groups.filter((g) => !listed.has(g.id) && canNestGroup(group.id, g.id, groups));
}

/** Does the group list this fixture itself (not through a nested group)? */
export function holdsFixture(group: Group, fixtureId: string): boolean {
  return directFixtureIds(group).includes(fixtureId);
}

/** The members of `group` with `fixtureIds` appended as fixtures (those it already lists are skipped). */
export function withFixtures(group: Group, fixtureIds: readonly string[]): GroupMember[] {
  const have = new Set(directFixtureIds(group));
  const added = fixtureIds.filter((id) => !have.has(id));
  return [...group.members, ...added.map((fixtureId) => ({ fixtureId }) as GroupMember)];
}

/** The members of `group` without these fixtures (nested groups stay). */
export function withoutFixtures(group: Group, fixtureIds: ReadonlySet<string>): GroupMember[] {
  return group.members.filter((m) => !('fixtureId' in m && fixtureIds.has(m.fixtureId)));
}

/** Move the member at `index` by `delta` places (clamped); returns a new list. */
export function moveMember(
  members: readonly GroupMember[],
  index: number,
  delta: number,
): GroupMember[] {
  const target = Math.max(0, Math.min(members.length - 1, index + delta));
  if (index < 0 || index >= members.length || target === index) return [...members];
  const next = [...members];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item as GroupMember);
  return next;
}

export const sameMembers = (a: readonly GroupMember[], b: readonly GroupMember[]): boolean =>
  a.length === b.length && a.every((m, i) => memberKey(m) === memberKey(b[i] as GroupMember));

export const memberKey = (m: GroupMember): string =>
  'fixtureId' in m ? `f:${m.fixtureId}` : `g:${m.groupId}`;

// ---- where a new group icon goes ------------------------------------------------------------

export interface PlanPos {
  x: number;
  y: number;
}

/** How far above the fixtures an icon is dropped (meters). */
const ICON_GAP_M = 1;
/** Two icons closer than this (meters) count as overlapping: wide enough for a typical label. */
const OVERLAP_W_M = 2.4;
const OVERLAP_H_M = 0.7;
const STACK_STEP_M = 0.8;

/**
 * Where to put the icon of a group whose fixtures are at `points` (plan meters): centered
 * above their bounding box. A spot that would sit on another icon moves further up until it is
 * free. With no fixtures on the plan it goes to `fallback`.
 */
export function suggestIconPosition(
  points: readonly PlanPos[],
  others: readonly PlanPos[],
  fallback: PlanPos,
): PlanPos {
  let x = fallback.x;
  let y = fallback.y;
  if (points.length > 0) {
    const xs = points.map((p) => p.x);
    const ys = points.map((p) => p.y);
    x = (Math.min(...xs) + Math.max(...xs)) / 2;
    y = Math.max(...ys) + ICON_GAP_M;
  }
  const clash = (p: PlanPos): boolean =>
    others.some((o) => Math.abs(o.x - p.x) < OVERLAP_W_M && Math.abs(o.y - p.y) < OVERLAP_H_M);
  for (let i = 0; i < 40 && clash({ x, y }); i += 1) y += STACK_STEP_M;
  return { x: round(x), y: round(y) };
}

const round = (n: number): number => Math.round(n * 100) / 100;

/** The drag data type of a group tile dragged from the Groups panel onto the 2D plan. */
export const GROUP_DRAG_TYPE = 'application/x-beacon-group';
