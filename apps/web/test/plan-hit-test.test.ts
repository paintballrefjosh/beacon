import { describe, expect, it } from 'vitest';
import { glyphFor, isUnplaced, labelFor } from '../src/lib/plan/glyph.js';
import {
  LabelCuller,
  applyLasso,
  hitTest,
  lassoSelect,
  rectFromCorners,
} from '../src/lib/plan/hit-test.js';
import type { HitItem } from '../src/lib/plan/hit-test.js';
import { fixtureProfileSchema } from '@beacon/core';

const items: HitItem[] = [
  { id: 'a', x: 100, y: 100, r: 14 },
  { id: 'b', x: 110, y: 100, r: 14 },
  { id: 'c', x: 300, y: 200, r: 14 },
];

describe('hitTest', () => {
  it('finds the fixture under the pointer and nothing in empty space', () => {
    expect(hitTest(items, { x: 300, y: 205 })).toBe('c');
    expect(hitTest(items, { x: 200, y: 200 })).toBeNull();
    expect(hitTest([], { x: 0, y: 0 })).toBeNull();
  });

  it('prefers the clearly closer centre, else the topmost', () => {
    expect(hitTest(items, { x: 98, y: 100 })).toBe('a');
    expect(hitTest(items, { x: 112, y: 100 })).toBe('b');
    // Midway between two overlapping glyphs: the later (drawn on top) one wins.
    expect(hitTest(items, { x: 105, y: 100 })).toBe('b');
  });

  it('respects each item radius', () => {
    expect(hitTest([{ id: 'big', x: 0, y: 0, r: 40 }], { x: 30, y: 20 })).toBe('big');
    expect(hitTest([{ id: 'small', x: 0, y: 0, r: 5 }], { x: 6, y: 0 })).toBeNull();
  });
});

describe('lasso selection', () => {
  it('normalises corners dragged in any direction', () => {
    expect(rectFromCorners({ x: 50, y: 40 }, { x: 10, y: 90 })).toEqual({
      minX: 10,
      maxX: 50,
      minY: 40,
      maxY: 90,
    });
  });

  it('selects the items whose centre is inside, edges included', () => {
    const rect = rectFromCorners({ x: 90, y: 90 }, { x: 110, y: 110 });
    expect(lassoSelect(items, rect)).toEqual(['a', 'b']);
    expect(lassoSelect(items, rectFromCorners({ x: 0, y: 0 }, { x: 5, y: 5 }))).toEqual([]);
    expect(lassoSelect(items, rectFromCorners({ x: 0, y: 0 }, { x: 1000, y: 1000 }))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('replaces or extends the existing selection', () => {
    expect(applyLasso(['x', 'a'], ['a', 'b'], false)).toEqual(['a', 'b']);
    expect(applyLasso(['x', 'a'], ['a', 'b'], true)).toEqual(['x', 'a', 'b']);
  });
});

describe('LabelCuller', () => {
  it('refuses overlapping labels and accepts separate ones', () => {
    const culler = new LabelCuller(32);
    expect(culler.tryPlace({ minX: 0, maxX: 30, minY: 0, maxY: 14 })).toBe(true);
    expect(culler.tryPlace({ minX: 20, maxX: 50, minY: 5, maxY: 19 })).toBe(false);
    expect(culler.tryPlace({ minX: 30, maxX: 60, minY: 0, maxY: 14 })).toBe(true);
    expect(culler.tryPlace({ minX: 100, maxX: 130, minY: 100, maxY: 114 })).toBe(true);
  });
});

function profile(channels: string[], cells = 0) {
  return fixtureProfileSchema.parse({
    id: '018f0000-0000-7000-8000-000000000001',
    manufacturer: 'Acme',
    model: 'Test',
    shortName: 'Test',
    source: 'user',
    modes: [
      {
        id: '018f0000-0000-7000-8000-000000000002',
        name: 'Mode',
        footprint: channels.length,
        ...(cells > 1
          ? {
              cells: Array.from({ length: cells }, (_, i) => ({ index: i, name: `Cell ${i + 1}` })),
            }
          : {}),
        channels: channels.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  });
}

const fixtureRef = { modeId: '018f0000-0000-7000-8000-000000000002' } as never;

describe('glyphFor', () => {
  it('uses a moving-head glyph for pan/tilt profiles', () => {
    const g = glyphFor(fixtureRef, profile(['Pan', 'Tilt', 'Dimmer']));
    expect(g.kind).toBe('moving');
  });

  it('uses a bar for multi-cell profiles with a length from the cell count', () => {
    const g = glyphFor(fixtureRef, profile(['Dimmer', 'ColorAdd_R'], 8));
    expect(g.kind).toBe('bar');
    expect(g.cells).toBe(8);
    expect(g.sizeM).toBeGreaterThanOrEqual(0.5);
  });

  it('falls back to a round par, and to a par when the profile is unknown', () => {
    expect(glyphFor(fixtureRef, profile(['Dimmer', 'ColorAdd_R'])).kind).toBe('par');
    expect(glyphFor(fixtureRef, undefined).kind).toBe('par');
  });

  it('uses stated physical dimensions when the profile has them', () => {
    const p = profile(['Dimmer']);
    const sized = { ...p, physical: { widthMm: 400, depthMm: 400 } } as typeof p;
    expect(glyphFor(fixtureRef, sized).sizeM).toBeCloseTo(0.4, 6);
  });
});

describe('labels and unplaced', () => {
  it('formats labels for each mode', () => {
    const f = { number: 101, name: 'Front Wash' };
    expect(labelFor(f, 'number')).toBe('101');
    expect(labelFor(f, 'name')).toBe('Front Wash');
    expect(labelFor(f, 'both')).toBe('101 Front Wash');
    expect(labelFor(f, 'none')).toBe('');
    expect(labelFor(f, 'number', 0.804)).toBe('101 80%');
    expect(labelFor(f, 'none', 1)).toBe('100%');
  });

  it('treats an all-zero position as unplaced', () => {
    expect(isUnplaced({ position: { x: 0, y: 0, z: 0 } })).toBe(true);
    expect(isUnplaced({ position: { x: 0, y: 0, z: 4 } })).toBe(false);
    expect(isUnplaced({ position: { x: 0.5, y: 0, z: 0 } })).toBe(false);
  });
});
