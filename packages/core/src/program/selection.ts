import type { Group } from '../schemas/index.js';

/**
 * Expand a selection of group ids and/or fixture ids into ordered, de-duplicated fixture ids.
 * An id that names a group is replaced by that group's `fixtureIds` (in group order); any
 * other id is kept as a fixture id. First occurrence wins, so order is preserved. With
 * `knownFixtures`, ids that are not in the set are dropped.
 */
export function expandSelection(
  selection: readonly string[],
  groups: ReadonlyMap<string, Pick<Group, 'fixtureIds'>> | readonly Group[],
  knownFixtures?: ReadonlySet<string>,
): string[] {
  const lookup: ReadonlyMap<string, Pick<Group, 'fixtureIds'>> = groups instanceof Map
    ? (groups as ReadonlyMap<string, Pick<Group, 'fixtureIds'>>)
    : new Map((groups as readonly Group[]).map((g) => [g.id as string, g]));
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (id: string) => {
    if (seen.has(id) || (knownFixtures && !knownFixtures.has(id))) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of selection) {
    const group = lookup.get(id);
    if (group) for (const f of group.fixtureIds) add(f);
    else add(id);
  }
  return out;
}
