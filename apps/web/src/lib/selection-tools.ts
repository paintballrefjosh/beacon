/**
 * The selection tools of the fixture right-click menu (SPEC §10.2, "Select"): same type, invert,
 * odd, even, first half, second half. They are pure: they take the ordered selection and the
 * fixtures that can be selected, and return the new ordered selection. The order matters (it is
 * the order effects spread their phase in and the order a new group is made in), so every tool
 * says what order it returns.
 */

/** What the tools need to know about a fixture. */
export interface SelectableFixture {
  id: string;
  profileId: string;
}

export const SELECT_TOOLS = [
  'sameType',
  'invert',
  'odd',
  'even',
  'firstHalf',
  'secondHalf',
  'clear',
] as const;
export type SelectTool = (typeof SELECT_TOOLS)[number];

/** Tools that split the selection by position need at least two fixtures to mean anything. */
export const NEEDS_TWO: ReadonlySet<SelectTool> = new Set([
  'odd',
  'even',
  'firstHalf',
  'secondHalf',
]);

/**
 * The current selection followed by every other fixture of the same profile as any selected
 * one, in the order of `fixtures` (the fixture number order).
 */
export function sameType(
  selection: readonly string[],
  fixtures: readonly SelectableFixture[],
): string[] {
  const profiles = new Set(
    fixtures.filter((f) => selection.includes(f.id)).map((f) => f.profileId),
  );
  const chosen = new Set(selection);
  const added = fixtures
    .filter((f) => profiles.has(f.profileId) && !chosen.has(f.id))
    .map((f) => f.id);
  return [...selection, ...added];
}

/** Every selectable fixture that is not selected now, in the order of `fixtures`. */
export function invert(
  selection: readonly string[],
  fixtures: readonly SelectableFixture[],
): string[] {
  const chosen = new Set(selection);
  return fixtures.filter((f) => !chosen.has(f.id)).map((f) => f.id);
}

/** The 1st, 3rd, 5th... of the selection (counting from 1), in selection order. */
export function odd(selection: readonly string[]): string[] {
  return selection.filter((_, index) => index % 2 === 0);
}

/** The 2nd, 4th, 6th... of the selection (counting from 1), in selection order. */
export function even(selection: readonly string[]): string[] {
  return selection.filter((_, index) => index % 2 === 1);
}

/** How many fixtures the first half holds: the middle one of an odd count goes to it. */
const firstHalfSize = (count: number): number => Math.ceil(count / 2);

/** The first half of the selection, in selection order (the middle one of an odd count is in it). */
export function firstHalf(selection: readonly string[]): string[] {
  return selection.slice(0, firstHalfSize(selection.length));
}

/** The second half of the selection, in selection order. */
export function secondHalf(selection: readonly string[]): string[] {
  return selection.slice(firstHalfSize(selection.length));
}

/** Apply a tool. `fixtures` are the fixtures that can be selected (those on the plan or list). */
export function applySelectTool(
  tool: SelectTool,
  selection: readonly string[],
  fixtures: readonly SelectableFixture[],
): string[] {
  switch (tool) {
    case 'sameType':
      return sameType(selection, fixtures);
    case 'invert':
      return invert(selection, fixtures);
    case 'odd':
      return odd(selection);
    case 'even':
      return even(selection);
    case 'firstHalf':
      return firstHalf(selection);
    case 'secondHalf':
      return secondHalf(selection);
    case 'clear':
      return [];
  }
}

/** A point on the plan, in screen pixels (x to the right, y down) or any consistent space. */
export interface Positioned {
  id: string;
  x: number;
  y: number;
}

/**
 * Left to right on the plan: by x, and fixtures in the same column (within `tolerance`) from the
 * top down. This is the order a box selection gets, because a drag has no click order.
 * The sort is stable, so fixtures at the same spot keep the order they were given in.
 */
export function leftToRight<T extends Positioned>(items: readonly T[], tolerance = 1): T[] {
  const column = (x: number): number => Math.round(x / tolerance);
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => column(a.item.x) - column(b.item.x) || a.item.y - b.item.y || a.index - b.index)
    .map(({ item }) => item);
}
