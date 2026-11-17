import { describe, expect, it } from 'vitest';
import {
  MAX_SCALE,
  MIN_SCALE,
  boundsOf,
  facing,
  fitView,
  niceScaleLength,
  normalizeDeg,
  panBy,
  screenToWorld,
  unionRects,
  visibleWorld,
  worldToScreen,
  yawFromVector,
  zoomAt,
} from '../src/lib/plan/geometry.js';
import type { View } from '../src/lib/plan/geometry.js';

const view: View = { x: 400, y: 500, scale: 40 };

describe('world and screen coordinates', () => {
  it('maps the origin to the view offset and flips y (upstage is up)', () => {
    expect(worldToScreen(view, { x: 0, y: 0 })).toEqual({ x: 400, y: 500 });
    expect(worldToScreen(view, { x: 2, y: 3 })).toEqual({ x: 480, y: 380 });
    expect(worldToScreen(view, { x: -1, y: -1 })).toEqual({ x: 360, y: 540 });
  });

  it('round-trips through pan and zoom', () => {
    const moved = zoomAt(panBy(view, 33, -17), { x: 210, y: 90 }, 1.7);
    for (const p of [
      { x: 0, y: 0 },
      { x: 4.25, y: 7.5 },
      { x: -3.1, y: -2 },
    ]) {
      const back = screenToWorld(moved, worldToScreen(moved, p));
      expect(back.x).toBeCloseTo(p.x, 9);
      expect(back.y).toBeCloseTo(p.y, 9);
    }
  });

  it('pans by a screen delta', () => {
    expect(panBy(view, 10, -5)).toEqual({ x: 410, y: 495, scale: 40 });
  });
});

describe('zoomAt', () => {
  it('keeps the world point under the cursor fixed', () => {
    const anchor = { x: 123, y: 456 };
    const before = screenToWorld(view, anchor);
    for (const factor of [0.5, 1.3, 2.2]) {
      const zoomed = zoomAt(view, anchor, factor);
      const after = screenToWorld(zoomed, anchor);
      expect(after.x).toBeCloseTo(before.x, 9);
      expect(after.y).toBeCloseTo(before.y, 9);
      expect(zoomed.scale).toBeCloseTo(40 * factor, 9);
    }
  });

  it('clamps the scale and leaves the anchor alone at the limit', () => {
    const anchor = { x: 50, y: 60 };
    const max = zoomAt({ x: 0, y: 0, scale: MAX_SCALE }, anchor, 10);
    expect(max.scale).toBe(MAX_SCALE);
    expect(max).toEqual({ x: 0, y: 0, scale: MAX_SCALE });
    expect(zoomAt(view, anchor, 1e-6).scale).toBe(MIN_SCALE);
  });
});

describe('bounds and fit', () => {
  it('computes bounds and unions', () => {
    expect(boundsOf([])).toBeNull();
    expect(
      boundsOf([
        { x: 1, y: 5 },
        { x: -2, y: 3 },
      ]),
    ).toEqual({ minX: -2, maxX: 1, minY: 3, maxY: 5 });
    expect(unionRects(null, null)).toBeNull();
    expect(
      unionRects({ minX: 0, maxX: 1, minY: 0, maxY: 1 }, { minX: -1, maxX: 0.5, minY: 0, maxY: 3 }),
    ).toEqual({ minX: -1, maxX: 1, minY: 0, maxY: 3 });
  });

  it('fits a rectangle centred with padding', () => {
    const world = { minX: -10, maxX: 10, minY: 0, maxY: 12 };
    const size = { width: 800, height: 600 };
    const fitted = fitView(world, size, 40);
    // Width limits: (800 - 80) / 20 = 36; height would allow (600 - 80) / 12 = 43.3.
    expect(fitted.scale).toBeCloseTo(36, 9);
    const centre = worldToScreen(fitted, { x: 0, y: 6 });
    expect(centre.x).toBeCloseTo(400, 9);
    expect(centre.y).toBeCloseTo(300, 9);
    const visible = visibleWorld(fitted, size);
    expect(visible.minX).toBeLessThan(-10);
    expect(visible.maxX).toBeGreaterThan(10);
  });

  it('survives an empty or degenerate rectangle', () => {
    const v = fitView({ minX: 1, maxX: 1, minY: 1, maxY: 1 }, { width: 100, height: 100 });
    expect(Number.isFinite(v.scale) && Number.isFinite(v.x) && Number.isFinite(v.y)).toBe(true);
    expect(v.scale).toBeLessThanOrEqual(MAX_SCALE);
  });
});

describe('orientation', () => {
  it('yaw 0 faces downstage and turns counter-clockwise', () => {
    const f0 = facing(0);
    expect(f0.x).toBeCloseTo(0, 9);
    expect(f0.y).toBeCloseTo(-1, 9);
    const f90 = facing(90);
    expect(f90.x).toBeCloseTo(1, 9);
    expect(f90.y).toBeCloseTo(0, 9);
  });

  it('inverts facing', () => {
    for (const deg of [0, 15, 90, 135, 180, 271, 359]) {
      expect(yawFromVector(facing(deg))).toBeCloseTo(deg, 6);
    }
    expect(normalizeDeg(-15)).toBe(345);
    expect(normalizeDeg(375)).toBe(15);
  });
});

describe('scale bar', () => {
  it('picks a round length near the target width', () => {
    expect(niceScaleLength(40, 100)).toBe(2);
    expect(niceScaleLength(10, 100)).toBe(10);
    expect(niceScaleLength(100, 100)).toBe(1);
    expect(niceScaleLength(400, 100)).toBe(0.2);
  });
});
