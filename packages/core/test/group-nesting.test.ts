import { describe, expect, it } from 'vitest';
import {
  canNestGroup,
  childGroupIds,
  directFixtureIds,
  expandSelection,
  groupDescendantIds,
  resolveGroupFixtures,
} from '../src/index.js';
import type { FixtureId, GroupId } from '../src/index.js';
import { group, tid } from './program-helpers.js';

const fid = (n: number) => tid<FixtureId>('fixture', n);
const gid = (n: number) => tid<GroupId>('group', n);

describe('resolveGroupFixtures', () => {
  it('lists a flat group in its own order', () => {
    const g = group(1, [fid(3), fid(1), fid(2)]);
    expect(resolveGroupFixtures(g.id, [g])).toEqual([fid(3), fid(1), fid(2)]);
  });

  it('expands nested groups depth first, in member order', () => {
    // Parent: fixture 9, then group 2 (fixtures 4, 5), then fixture 7, then group 3 (fixture 6).
    const inner = group(2, [fid(4), fid(5)]);
    const other = group(3, [fid(6)]);
    const parent = {
      ...group(1, []),
      members: [
        { fixtureId: fid(9) },
        { groupId: inner.id },
        { fixtureId: fid(7) },
        { groupId: other.id },
      ],
    };
    expect(resolveGroupFixtures(parent.id, [parent, inner, other])).toEqual([
      fid(9),
      fid(4),
      fid(5),
      fid(7),
      fid(6),
    ]);
  });

  it('keeps the first occurrence of a fixture that appears more than once', () => {
    const a = group(2, [fid(1), fid(2)]);
    const b = group(3, [fid(2), fid(3)]);
    const parent = {
      ...group(1, [fid(3)]),
      members: [{ fixtureId: fid(3) }, { groupId: a.id }, { groupId: b.id }],
    };
    expect(resolveGroupFixtures(parent.id, [parent, a, b])).toEqual([fid(3), fid(1), fid(2)]);
  });

  it('follows deep nesting', () => {
    const groups = [
      group(1, [fid(1)], [gid(2)]),
      group(2, [fid(2)], [gid(3)]),
      group(3, [fid(3)], [gid(4)]),
      group(4, [fid(4)]),
    ];
    expect(resolveGroupFixtures(gid(1), groups)).toEqual([fid(1), fid(2), fid(3), fid(4)]);
    expect(resolveGroupFixtures(gid(3), groups)).toEqual([fid(3), fid(4)]);
  });

  it('does not loop on a cycle, and still lists every fixture once', () => {
    const groups = [group(1, [fid(1)], [gid(2)]), group(2, [fid(2)], [gid(1)])];
    expect(resolveGroupFixtures(gid(1), groups)).toEqual([fid(1), fid(2)]);
    expect(resolveGroupFixtures(gid(2), groups)).toEqual([fid(2), fid(1)]);
    const self = group(5, [fid(5)], [gid(5)]);
    expect(resolveGroupFixtures(self.id, [self])).toEqual([fid(5)]);
  });

  it('ignores missing groups, gives [] for an unknown group and can filter by known fixtures', () => {
    const g = group(1, [fid(1), fid(2)], [gid(99)]);
    expect(resolveGroupFixtures(g.id, [g])).toEqual([fid(1), fid(2)]);
    expect(resolveGroupFixtures(gid(42), [g])).toEqual([]);
    expect(resolveGroupFixtures(g.id, [g], new Set([fid(2)]))).toEqual([fid(2)]);
  });

  it('accepts a Map as well as a list', () => {
    const g = group(1, [fid(1)]);
    expect(resolveGroupFixtures(g.id, new Map([[g.id, g]]))).toEqual([fid(1)]);
  });
});

describe('expandSelection with nested groups', () => {
  it('replaces group ids by their resolved fixtures and keeps order and first occurrences', () => {
    const groups = [group(1, [fid(1)], [gid(2)]), group(2, [fid(2), fid(3)])];
    expect(expandSelection([fid(3), gid(1), fid(9)], groups)).toEqual([
      fid(3),
      fid(1),
      fid(2),
      fid(9),
    ]);
    expect(expandSelection([gid(2), gid(1)], groups)).toEqual([fid(2), fid(3), fid(1)]);
  });
});

describe('group tree helpers', () => {
  const groups = [
    group(1, [fid(1)], [gid(2), gid(3)]),
    group(2, [], [gid(4)]),
    group(3, []),
    group(4, [fid(2)]),
  ];

  it('separates direct fixtures and child groups', () => {
    const g = groups[0]!;
    expect(directFixtureIds(g)).toEqual([fid(1)]);
    expect(childGroupIds(g)).toEqual([gid(2), gid(3)]);
  });

  it('lists every group below one', () => {
    expect([...groupDescendantIds(gid(1), groups)].sort()).toEqual([gid(2), gid(3), gid(4)]);
    expect([...groupDescendantIds(gid(4), groups)]).toEqual([]);
  });

  it('tells which nestings would make a loop', () => {
    expect(canNestGroup(gid(1), gid(1), groups)).toBe(false); // itself
    expect(canNestGroup(gid(4), gid(1), groups)).toBe(false); // 1 already holds 4, so 4 cannot hold 1
    expect(canNestGroup(gid(2), gid(1), groups)).toBe(false); // 1 already holds 2, so 2 cannot hold 1
    expect(canNestGroup(gid(3), gid(2), groups)).toBe(true); // siblings
    expect(canNestGroup(gid(1), gid(4), groups)).toBe(true); // already below it is fine
  });
});
