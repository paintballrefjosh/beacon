import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  fixtureAdd,
  fixtureMove,
  fixturePatch,
  findOverlaps,
  firstFit,
  freeRanges,
  newId,
  nextFree,
  packSequential,
  profileAdd,
  spanOverflows,
} from '../src/index.js';
import type { FixtureId, FixtureModeId, FixtureProfileId, PatchSpan } from '../src/index.js';

const span = (id: string, universe: number, address: number, footprint: number): PatchSpan => ({
  id,
  universe,
  address,
  footprint,
});

describe('findOverlaps', () => {
  it('finds partial, contained and identical overlaps, per universe', () => {
    const spans = [
      span('a', 1, 1, 8),
      span('b', 1, 5, 8), // overlaps a at 5-8
      span('c', 1, 6, 2), // inside a and b
      span('d', 1, 20, 4),
      span('e', 1, 20, 4), // identical to d
      span('f', 2, 1, 8), // other universe
      span('g', 1, 13, 4), // touches b's end (12) only by adjacency: no overlap
    ];
    const pairs = findOverlaps(spans).map((o) => `${o.a}${o.b}:${o.from}-${o.to}`);
    expect(pairs.sort()).toEqual(['ab:5-8', 'ac:6-7', 'bc:6-7', 'de:20-23']);
  });

  it('only reports pairs that involve the given fixtures', () => {
    const spans = [
      span('a', 1, 1, 8),
      span('b', 1, 5, 8),
      span('x', 1, 100, 4),
      span('y', 1, 100, 4),
    ];
    expect(findOverlaps(spans, new Set(['a']))).toHaveLength(1);
    expect(findOverlaps(spans, new Set(['x']))).toHaveLength(1);
    expect(findOverlaps(spans, new Set(['zzz']))).toEqual([]);
  });
});

describe('free ranges and next free address', () => {
  it('computes free ranges and the first fit', () => {
    const spans = [span('a', 1, 1, 4), span('b', 1, 10, 3), span('c', 1, 500, 13)];
    expect(freeRanges(spans)).toEqual([
      { from: 5, to: 9 },
      { from: 13, to: 499 },
    ]);
    expect(freeRanges([])).toEqual([{ from: 1, to: 512 }]);
    expect(firstFit(spans, 5)).toBe(5);
    expect(firstFit(spans, 6)).toBe(13);
    expect(firstFit(spans, 600)).toBeNull();
    expect(firstFit([span('x', 1, 1, 512)], 1)).toBeNull();
  });

  it('answers for the universe, suggests a later one, and explains impossible requests', () => {
    const full = [span('a', 1, 1, 512), span('b', 2, 1, 500)];
    expect(nextFree([], { universe: 1, footprint: 8, count: 4 })).toMatchObject({
      address: 1,
      length: 32,
      suggestion: null,
    });
    expect(nextFree(full, { universe: 1, footprint: 8, count: 1 })).toMatchObject({
      address: null,
      suggestion: { universe: 2, address: 501 },
    });
    expect(nextFree(full, { universe: 1, footprint: 16, count: 1 })).toMatchObject({
      address: null,
      suggestion: { universe: 3, address: 1 },
    });
    expect(
      nextFree(full, { universe: 1, footprint: 8, count: 1, maxUniverse: 1 }).suggestion,
    ).toBeNull();
    const huge = nextFree([], { universe: 1, footprint: 100, count: 6 });
    expect(huge.address).toBeNull();
    expect(huge.reason).toMatch(/do not fit/);
  });
});

describe('packSequential', () => {
  it('packs in order with a gap and wraps to the next universe', () => {
    const result = packSequential([4, 4, 4], { universe: 1, address: 505 }, { gap: 0 });
    expect(result).toEqual({
      ok: true,
      placements: [
        { universe: 1, address: 505, wrapped: false },
        { universe: 1, address: 509, wrapped: false },
        { universe: 2, address: 1, wrapped: true },
      ],
    });
    const gapped = packSequential([8, 8], { universe: 1, address: 1 }, { gap: 2 });
    expect(gapped.ok && gapped.placements.map((p) => p.address)).toEqual([1, 11]);
  });

  it('fails without wrapping, for the first fixture, and past the last universe', () => {
    expect(
      packSequential([4, 4], { universe: 1, address: 509 }, { wrapUniverses: false }),
    ).toMatchObject({
      ok: false,
      failedIndex: 1,
    });
    expect(packSequential([8], { universe: 1, address: 510 })).toMatchObject({
      ok: false,
      failedIndex: 0,
    });
    expect(packSequential([8, 8], { universe: 1, address: 500 }, { maxUniverse: 1 })).toMatchObject(
      {
        ok: false,
        failedIndex: 1,
      },
    );
    expect(spanOverflows(span('a', 1, 509, 4))).toBe(false);
    expect(spanOverflows(span('a', 1, 510, 4))).toBe(true);
  });
});

describe('patch command definitions', () => {
  it('use the right permissions and are undoable show edits', () => {
    const profile = ALL_COMMAND_DEFINITIONS.filter((d) => d.name.startsWith('profile.'));
    const fixture = ALL_COMMAND_DEFINITIONS.filter(
      (d) => d.name.startsWith('fixture.') && !['fixture.park', 'fixture.unpark'].includes(d.name),
    );
    expect(profile.map((d) => d.name)).toEqual(['profile.add', 'profile.update', 'profile.delete']);
    expect(fixture).toHaveLength(7);
    for (const d of profile) expect(d.permission, d.name).toBe('library.edit');
    for (const d of fixture) expect(d.permission, d.name).toBe('patch.edit');
    for (const d of [...profile, ...fixture]) {
      expect(d.undoable, d.name).toBe(true);
      expect(d.showEdit, d.name).toBe(true);
      expect(d.liveOutput, d.name).toBe(false);
    }
  });

  it('validates inputs', () => {
    const profileId = newId<FixtureProfileId>();
    const modeId = newId<FixtureModeId>();
    expect(fixtureAdd.input.safeParse({ profileId, modeId }).data?.count).toBe(1);
    expect(fixtureAdd.input.safeParse({ profileId, modeId, count: 0 }).success).toBe(false);
    expect(fixtureAdd.input.safeParse({ profileId, modeId, universe: 1 }).success).toBe(false);
    expect(
      fixtureAdd.input.safeParse({ profileId, modeId, universe: 1, startAddress: 513 }).success,
    ).toBe(false);
    const id = newId<FixtureId>();
    expect(fixturePatch.input.safeParse({}).success).toBe(false);
    expect(
      fixturePatch.input.safeParse({ sequential: { ids: [id], universe: 1, address: 1 } }).success,
    ).toBe(true);
    expect(fixtureMove.input.safeParse({ moves: [] }).success).toBe(false);
    expect(profileAdd.input.safeParse({ id: profileId }).success).toBe(false);
  });
});
