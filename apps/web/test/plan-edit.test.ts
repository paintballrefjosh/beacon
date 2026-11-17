import { describe, expect, it } from 'vitest';
import {
  align,
  arrangeArc,
  arrangeGrid,
  arrangeLine,
  calibrateBackground,
  distribute,
  dragPositions,
  nudge,
  rotateYaw,
  snapPoint,
  snapValue,
} from '../src/lib/plan/edit.js';
import type { PlanPoint } from '../src/lib/plan/edit.js';

const pts = (...coords: [number, number][]): PlanPoint[] =>
  coords.map(([x, y], i) => ({ id: `f${i + 1}`, x, y }));

describe('snapping', () => {
  it('rounds to the nearest grid line without float noise', () => {
    expect(snapValue(1.26, 0.5)).toBe(1.5);
    expect(snapValue(1.24, 0.5)).toBe(1);
    expect(snapValue(-0.76, 0.5)).toBe(-1);
    expect(snapValue(0.3, 0.1)).toBe(0.3);
    expect(snapValue(2.7183, 0)).toBe(2.7183);
    expect(snapPoint({ x: 0.74, y: 3.26 }, 0.5)).toEqual({ x: 0.5, y: 3.5 });
  });

  it('snaps the dragged fixture and keeps the others at the same offsets', () => {
    const start = pts([1.1, 2.1], [2.4, 2.1], [1.1, 4]);
    const moved = dragPositions(
      start,
      { x: 0.52, y: -0.1 },
      { grid: 0.5, snap: true, anchorId: 'f1' },
    );
    // f1 lands on (1.62 -> 1.5, 2.0 -> 2.0); the delta is applied to the rest.
    expect(moved[0]).toEqual({ id: 'f1', x: 1.5, y: 2 });
    expect(moved[1]).toEqual({ id: 'f2', x: 2.8, y: 2 });
    expect(moved[2]).toEqual({ id: 'f3', x: 1.5, y: 3.9 });
  });

  it('does not snap when disabled or bypassed', () => {
    const start = pts([1.1, 2.1]);
    expect(dragPositions(start, { x: 0.123, y: 0.456 }, { grid: 0.5, snap: false })).toEqual([
      { id: 'f1', x: 1.223, y: 2.556 },
    ]);
    expect(dragPositions([], { x: 1, y: 1 }, { grid: 0.5, snap: true })).toEqual([]);
  });

  it('nudges and rotates', () => {
    expect(nudge(pts([1, 1], [2, 2]), 0.1, -0.2)).toEqual([
      { id: 'f1', x: 1.1, y: 0.8 },
      { id: 'f2', x: 2.1, y: 1.8 },
    ]);
    expect(rotateYaw(350, 15)).toBe(5);
    expect(rotateYaw(0, -15)).toBe(345);
  });
});

describe('align', () => {
  const items = pts([1, 1], [4, 3], [2, 5]);

  it('aligns to the bounding box edges (top is upstage)', () => {
    expect(align(items, 'left').map((p) => p.x)).toEqual([1, 1]);
    expect(align(items, 'right').map((p) => p.x)).toEqual([4, 4]);
    expect(align(items, 'top').map((p) => [p.id, p.y])).toEqual([
      ['f1', 5],
      ['f2', 5],
    ]);
    expect(align(items, 'bottom').map((p) => [p.id, p.y])).toEqual([
      ['f2', 1],
      ['f3', 1],
    ]);
  });

  it('centres on the box centre and returns only fixtures that move', () => {
    const centred = align(items, 'centerX');
    expect(centred.every((p) => p.x === 2.5)).toBe(true);
    expect(align(items, 'centerY').map((p) => p.y)).toEqual([3, 3, 3].slice(0, 2));
    expect(align(pts([1, 1]), 'left')).toEqual([]);
    expect(align(pts([1, 1], [1, 5]), 'left')).toEqual([]);
  });
});

describe('distribute', () => {
  it('spaces items evenly between the outermost two', () => {
    const out = distribute(pts([0, 0], [1, 1], [10, 2], [4, 3]), 'x');
    const byId = Object.fromEntries(out.map((p) => [p.id, p.x]));
    // Sorted by x: f1 0, f2 1, f4 4, f3 10 -> step 10/3.
    expect(byId['f2']).toBeCloseTo(3.333, 3);
    expect(byId['f4']).toBeCloseTo(6.667, 3);
    expect(byId['f1']).toBeUndefined();
    expect(byId['f3']).toBeUndefined();
  });

  it('works on y and needs three items', () => {
    const out = distribute(pts([0, 0], [5, 7], [0, 10]), 'y');
    expect(out).toEqual([{ id: 'f2', x: 5, y: 5 }]);
    expect(distribute(pts([0, 0], [1, 1]), 'x')).toEqual([]);
  });

  it('returns nothing when already even', () => {
    expect(distribute(pts([0, 0], [2, 0], [4, 0]), 'x')).toEqual([]);
  });
});

describe('arrange', () => {
  it('lays a line centred on the centroid, in selection order', () => {
    const out = arrangeLine(pts([0, 0], [10, 10], [4, 2]), { spacing: 2, angleDeg: 0 });
    const cx = (0 + 10 + 4) / 3;
    const cy = (0 + 10 + 2) / 3;
    expect(out.map((p) => p.id)).toEqual(['f1', 'f2', 'f3']);
    expect(out[0]?.x).toBeCloseTo(cx - 2, 3);
    expect(out[1]?.x).toBeCloseTo(cx, 3);
    expect(out[2]?.x).toBeCloseTo(cx + 2, 3);
    expect(out.every((p) => Math.abs(p.y - cy) < 1e-3)).toBe(true);
  });

  it('lays a diagonal line', () => {
    const out = arrangeLine(pts([0, 0], [0, 0]), { spacing: Math.SQRT2, angleDeg: 45 });
    expect(out[0]).toEqual({ id: 'f1', x: -0.5, y: -0.5 });
    expect(out[1]).toEqual({ id: 'f2', x: 0.5, y: 0.5 });
  });

  it('places an arc on the given radius', () => {
    const out = arrangeArc(pts([0, 0], [0, 0], [0, 0], [0, 0], [0, 0]), {
      radius: 3,
      startDeg: 0,
      sweepDeg: 180,
    });
    expect(out[0]).toEqual({ id: 'f1', x: 3, y: 0 });
    expect(out[2]?.x).toBeCloseTo(0, 3);
    expect(out[2]?.y).toBeCloseTo(3, 3);
    expect(out[4]?.x).toBeCloseTo(-3, 3);
    for (const p of out) expect(Math.hypot(p.x, p.y)).toBeCloseTo(3, 2);
    // A single fixture sits in the middle of the arc.
    const one = arrangeArc(pts([0, 0]), { radius: 2, startDeg: 0, sweepDeg: 180 });
    expect(one[0]?.x).toBeCloseTo(0, 3);
    expect(one[0]?.y).toBeCloseTo(2, 3);
  });

  it('fills a grid row by row from the top-left of the bounds', () => {
    const out = arrangeGrid(pts([2, 8], [6, 4], [3, 5], [4, 6], [5, 7]), {
      columns: 2,
      spacingX: 1.5,
      spacingY: 2,
    });
    expect(out).toEqual([
      { id: 'f1', x: 2, y: 8 },
      { id: 'f2', x: 3.5, y: 8 },
      { id: 'f3', x: 2, y: 6 },
      { id: 'f4', x: 3.5, y: 6 },
      { id: 'f5', x: 2, y: 4 },
    ]);
    expect(arrangeGrid([], { columns: 3, spacingX: 1, spacingY: 1 })).toEqual([]);
    expect(arrangeLine([], { spacing: 1, angleDeg: 0 })).toEqual([]);
  });
});

describe('background calibration', () => {
  const bg = { x: 0, y: 6, widthM: 20, heightM: 10 };

  it('scales so the picked distance matches, keeping the aspect ratio', () => {
    // Two points 4 m apart on the plan that should be 8 m: double the size.
    const out = calibrateBackground(bg, { x: 0, y: 0 }, { x: 4, y: 0 }, 8);
    expect(out).toEqual({ widthM: 40, heightM: 20, x: 0, y: 12 });
    expect(out && out.widthM / out.heightM).toBe(2);
  });

  it('keeps the first picked point fixed', () => {
    const a = { x: 3, y: 2 };
    const out = calibrateBackground(bg, a, { x: 3, y: 5 }, 1.5);
    expect(out).not.toBeNull();
    if (!out) return;
    const factor = 0.5;
    expect(out.widthM).toBe(10);
    expect(out.heightM).toBe(5);
    expect(out.x).toBeCloseTo(a.x + (bg.x - a.x) * factor, 6);
    expect(out.y).toBeCloseTo(a.y + (bg.y - a.y) * factor, 6);
  });

  it('rejects a degenerate pick or a non-positive distance', () => {
    expect(calibrateBackground(bg, { x: 1, y: 1 }, { x: 1, y: 1 }, 5)).toBeNull();
    expect(calibrateBackground(bg, { x: 0, y: 0 }, { x: 1, y: 0 }, 0)).toBeNull();
    expect(calibrateBackground(bg, { x: 0, y: 0 }, { x: 1, y: 0 }, -2)).toBeNull();
  });
});
