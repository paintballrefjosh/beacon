import { describe, expect, it } from 'vitest';
import { lassoSelect, rectFromCorners } from '../src/lib/plan/hit-test.js';
import type { HitItem } from '../src/lib/plan/hit-test.js';
import {
  applySelectTool,
  even,
  firstHalf,
  invert,
  leftToRight,
  odd,
  sameType,
  secondHalf,
} from '../src/lib/selection-tools.js';

/** The selection tools of the fixture menu, and the left-to-right order of a box selection. */

const fixtures = [
  { id: 'p1', profileId: 'par' },
  { id: 'p2', profileId: 'par' },
  { id: 'm1', profileId: 'mover' },
  { id: 'p3', profileId: 'par' },
  { id: 'm2', profileId: 'mover' },
  { id: 'w1', profileId: 'wash' },
];

describe('same type', () => {
  it('adds every fixture of the selected profiles after the selection, in fixture order', () => {
    expect(sameType(['p2'], fixtures)).toEqual(['p2', 'p1', 'p3']);
    expect(sameType(['m2', 'p3'], fixtures)).toEqual(['m2', 'p3', 'p1', 'p2', 'm1']);
  });

  it('changes nothing when every fixture of the type is selected, or nothing is', () => {
    expect(sameType(['w1'], fixtures)).toEqual(['w1']);
    expect(sameType([], fixtures)).toEqual([]);
  });
});

describe('invert', () => {
  it('selects every other fixture in fixture order', () => {
    expect(invert(['p1', 'm1'], fixtures)).toEqual(['p2', 'p3', 'm2', 'w1']);
    expect(invert([], fixtures).length).toBe(fixtures.length);
    expect(
      invert(
        fixtures.map((f) => f.id),
        fixtures,
      ),
    ).toEqual([]);
  });
});

describe('odd, even and halves work on the selection order', () => {
  const order = ['d', 'a', 'c', 'b', 'e'];
  it('odd is the 1st, 3rd, 5th; even the 2nd and 4th', () => {
    expect(odd(order)).toEqual(['d', 'c', 'e']);
    expect(even(order)).toEqual(['a', 'b']);
  });

  it('the middle fixture of an odd count is in the first half', () => {
    expect(firstHalf(order)).toEqual(['d', 'a', 'c']);
    expect(secondHalf(order)).toEqual(['b', 'e']);
    expect(firstHalf(['a', 'b', 'c', 'd'])).toEqual(['a', 'b']);
    expect(secondHalf(['a', 'b', 'c', 'd'])).toEqual(['c', 'd']);
  });

  it('handles one and no fixtures', () => {
    expect(odd(['a'])).toEqual(['a']);
    expect(even(['a'])).toEqual([]);
    expect(firstHalf(['a'])).toEqual(['a']);
    expect(secondHalf(['a'])).toEqual([]);
    expect(odd([])).toEqual([]);
  });

  it('applySelectTool routes to the tools and clears', () => {
    expect(applySelectTool('odd', order, fixtures)).toEqual(['d', 'c', 'e']);
    expect(applySelectTool('secondHalf', order, fixtures)).toEqual(['b', 'e']);
    expect(applySelectTool('sameType', ['m1'], fixtures)).toEqual(['m1', 'm2']);
    expect(applySelectTool('invert', ['p1'], fixtures)).toHaveLength(5);
    expect(applySelectTool('clear', order, fixtures)).toEqual([]);
  });
});

describe('left to right', () => {
  it('orders by x, then from the top down within a column', () => {
    const items = [
      { id: 'c', x: 300, y: 100 },
      { id: 'a2', x: 100, y: 200 },
      { id: 'a1', x: 100, y: 50 },
      { id: 'b', x: 200, y: 80 },
    ];
    expect(leftToRight(items).map((i) => i.id)).toEqual(['a1', 'a2', 'b', 'c']);
  });

  it('treats positions less than a pixel apart as one column, and keeps ties in input order', () => {
    const items = [
      { id: 'low', x: 100.2, y: 90 },
      { id: 'high', x: 100, y: 10 },
      { id: 'same1', x: 50, y: 5 },
      { id: 'same2', x: 50, y: 5 },
    ];
    expect(leftToRight(items).map((i) => i.id)).toEqual(['same1', 'same2', 'high', 'low']);
  });

  it('is the order a box selection on the plan comes out in (fixtures listed in number order)', () => {
    // Fixture 1 is on the right, fixture 3 on the left: the box gives 3, 2, 1.
    const items: HitItem[] = [
      { id: 'f1', x: 300, y: 100, r: 14 },
      { id: 'f2', x: 200, y: 100, r: 14 },
      { id: 'f3', x: 100, y: 100, r: 14 },
      { id: 'out', x: 900, y: 900, r: 14 },
    ];
    const box = rectFromCorners({ x: 0, y: 0 }, { x: 400, y: 400 });
    expect(lassoSelect(items, box)).toEqual(['f3', 'f2', 'f1']);
  });
});
