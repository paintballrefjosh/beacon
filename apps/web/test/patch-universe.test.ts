import { describe, expect, it } from 'vitest';
import {
  UNIVERSE_SIZE,
  blocksOf,
  clampStart,
  columnsForWidth,
  freeAddressCount,
  hueOf,
  overlapRuns,
  rangeText,
  segmentsOf,
  usedUniverses,
} from '../src/lib/patch-universe.js';
import { buildRows } from '../src/lib/patch-rows.js';
import type { PatchRow } from '../src/lib/patch-rows.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const profile = makeProfile(); // modes: 3 channels, 7 channels

function rows(specs: { number: number; universe?: number; address?: number }[]): PatchRow[] {
  const fixtures = specs.map((spec) =>
    makeFixture(profile, {
      number: spec.number,
      name: `F${spec.number}`,
      ...(spec.universe !== undefined ? { universe: spec.universe } : {}),
      ...(spec.address !== undefined ? { address: spec.address } : {}),
    }),
  );
  const built = buildRows(fixtures, [profile], []);
  return [...built.patched, ...built.unpatched];
}

describe('usedUniverses', () => {
  it('lists the universes that have patched fixtures, ascending, without unpatched ones', () => {
    const list = rows([
      { number: 1, universe: 3, address: 1 },
      { number: 2, universe: 1, address: 1 },
      { number: 3, universe: 3, address: 10 },
      { number: 4 },
    ]);
    expect(usedUniverses(list)).toEqual([1, 3]);
    expect(usedUniverses([])).toEqual([]);
  });
});

describe('blocksOf', () => {
  it('gives every fixture of the universe its address range, in address order', () => {
    const list = rows([
      { number: 2, universe: 1, address: 10 },
      { number: 1, universe: 1, address: 1 },
      { number: 3, universe: 2, address: 1 },
      { number: 4 },
    ]);
    const blocks = blocksOf(list, 1);
    expect(blocks.map((b) => [b.row.number, b.start, b.end])).toEqual([
      [1, 1, 3],
      [2, 10, 12],
    ]);
    expect(blocks.every((b) => !b.conflict && !b.overflow)).toBe(true);
    expect(freeAddressCount(blocks)).toBe(UNIVERSE_SIZE - 6);
  });

  it('flags fixtures that share an address, and only those', () => {
    const list = rows([
      { number: 1, universe: 1, address: 1 }, // 1-3
      { number: 2, universe: 1, address: 3 }, // 3-5: shares 3 with 1
      { number: 3, universe: 1, address: 6 }, // 6-8: touches but does not overlap
    ]);
    const blocks = blocksOf(list, 1);
    expect(blocks.map((b) => b.conflict)).toEqual([true, true, false]);
    expect(overlapRuns(blocks)).toEqual([[3, 3]]);
  });

  it('cuts a fixture that runs past 512 and flags it', () => {
    const list = rows([{ number: 1, universe: 1, address: 511 }]);
    const [block] = blocksOf(list, 1);
    expect(block).toMatchObject({ start: 511, end: 512, overflow: true, conflict: true });
  });

  it('draws a fixture of unknown type as one address', () => {
    const fixture = makeFixture(profile, { number: 1, name: 'Ghost', universe: 1, address: 5 });
    const built = buildRows([fixture], [], []);
    const [block] = blocksOf(built.patched, 1);
    expect(block).toMatchObject({ start: 5, end: 5, unknownFootprint: true });
  });
});

describe('overlapRuns', () => {
  it('merges neighbouring overlapping addresses into runs', () => {
    const list = rows([
      { number: 1, universe: 1, address: 1 }, // 1-3
      { number: 2, universe: 1, address: 2 }, // 2-4
      { number: 3, universe: 1, address: 100 },
      { number: 4, universe: 1, address: 101 }, // 101-103: shares 101-102
    ]);
    expect(overlapRuns(blocksOf(list, 1))).toEqual([
      [2, 3],
      [101, 102],
    ]);
  });
});

describe('segmentsOf', () => {
  it('keeps a range inside one row in one piece', () => {
    expect(segmentsOf(1, 4, 32)).toEqual([{ row: 0, col: 0, span: 4, first: true }]);
  });

  it('splits a range that wraps onto the next rows', () => {
    expect(segmentsOf(31, 66, 32)).toEqual([
      { row: 0, col: 30, span: 2, first: true },
      { row: 1, col: 0, span: 32, first: false },
      { row: 2, col: 0, span: 2, first: false },
    ]);
  });

  it('depends on the number of columns', () => {
    expect(segmentsOf(15, 18, 16)).toEqual([
      { row: 0, col: 14, span: 2, first: true },
      { row: 1, col: 0, span: 2, first: false },
    ]);
  });
});

describe('clampStart', () => {
  it('keeps the whole footprint inside the universe', () => {
    expect(clampStart(0, 4)).toBe(1);
    expect(clampStart(-20, 4)).toBe(1);
    expect(clampStart(300, 4)).toBe(300);
    expect(clampStart(512, 4)).toBe(509);
    expect(clampStart(512, 1)).toBe(512);
  });
});

describe('small helpers', () => {
  it('writes ranges the way the table does', () => {
    expect(rangeText(2, 45, 48)).toBe('2.045–2.048');
    expect(rangeText(2, 45, 45)).toBe('2.045');
  });

  it('gives one stable, non-red hue per key', () => {
    expect(hueOf('abc')).toBe(hueOf('abc'));
    for (const key of ['a', 'b', 'profile-1', 'profile-2', 'x'.repeat(40)]) {
      const hue = hueOf(key);
      expect(hue).toBeGreaterThanOrEqual(30);
      expect(hue).toBeLessThan(330);
    }
  });

  it('chooses 32, 16 or 8 columns by width', () => {
    expect(columnsForWidth(0)).toBe(32);
    expect(columnsForWidth(1200)).toBe(32);
    expect(columnsForWidth(699)).toBe(16);
    expect(columnsForWidth(380)).toBe(16);
    expect(columnsForWidth(320)).toBe(8);
  });
});
