import { boundsOf, distance, normalizeDeg, roundM } from './geometry.js';
import type { Vec2 } from './geometry.js';

/** A fixture's plan position (meters). */
export interface PlanPoint extends Vec2 {
  id: string;
}

// ---- snapping -------------------------------------------------------------------------------

/** Snap a value to the nearest multiple of `grid` (no-op for a non-positive grid). */
export function snapValue(value: number, grid: number): number {
  if (!(grid > 0)) return value;
  return roundM(Math.round(value / grid) * grid);
}

export function snapPoint(point: Vec2, grid: number): Vec2 {
  return { x: snapValue(point.x, grid), y: snapValue(point.y, grid) };
}

/**
 * Where `start` positions end up when the group moves by `delta`. With `grid` set, the first
 * item (the one being dragged) snaps to the grid and the rest keep their offsets to it, so a
 * selection never deforms while it is dragged.
 */
export function dragPositions(
  start: readonly PlanPoint[],
  delta: Vec2,
  options: { grid?: number | undefined; snap: boolean; anchorId?: string | undefined },
): PlanPoint[] {
  const anchor = start.find((p) => p.id === options.anchorId) ?? start[0];
  if (!anchor) return [];
  let dx = delta.x;
  let dy = delta.y;
  if (options.snap && options.grid && options.grid > 0) {
    dx = snapValue(anchor.x + delta.x, options.grid) - anchor.x;
    dy = snapValue(anchor.y + delta.y, options.grid) - anchor.y;
  }
  return start.map((p) => ({ id: p.id, x: roundM(p.x + dx), y: roundM(p.y + dy) }));
}

/** Every item moved by the same offset (arrow-key nudging). */
export function nudge(items: readonly PlanPoint[], dx: number, dy: number): PlanPoint[] {
  return items.map((p) => ({ id: p.id, x: roundM(p.x + dx), y: roundM(p.y + dy) }));
}

/** Add `deltaDeg` to a yaw and keep it in [0, 360). */
export function rotateYaw(yaw: number, deltaDeg: number): number {
  return roundM(normalizeDeg(yaw + deltaDeg), 2);
}

// ---- align and distribute -----------------------------------------------------------------

export type AlignMode = 'left' | 'right' | 'top' | 'bottom' | 'centerX' | 'centerY';

/**
 * Align items to the edge or centre of their bounding box. `top` is upstage (largest y), the
 * top of the plan. Returns only the items that actually move.
 */
export function align(items: readonly PlanPoint[], mode: AlignMode): PlanPoint[] {
  const bounds = boundsOf(items);
  if (!bounds || items.length < 2) return [];
  const target = {
    left: bounds.minX,
    right: bounds.maxX,
    top: bounds.maxY,
    bottom: bounds.minY,
    centerX: (bounds.minX + bounds.maxX) / 2,
    centerY: (bounds.minY + bounds.maxY) / 2,
  }[mode];
  const horizontal = mode === 'left' || mode === 'right' || mode === 'centerX';
  return items
    .map((p) => ({
      id: p.id,
      x: horizontal ? roundM(target) : p.x,
      y: horizontal ? p.y : roundM(target),
    }))
    .filter((p, i) => p.x !== items[i]?.x || p.y !== items[i]?.y);
}

/**
 * Space items evenly along an axis between the outermost two (needs at least three). The
 * outer items stay; ties keep input order.
 */
export function distribute(items: readonly PlanPoint[], axis: 'x' | 'y'): PlanPoint[] {
  if (items.length < 3) return [];
  const sorted = [...items].sort((a, b) => a[axis] - b[axis]);
  const first = sorted[0] as PlanPoint;
  const last = sorted[sorted.length - 1] as PlanPoint;
  const step = (last[axis] - first[axis]) / (sorted.length - 1);
  const moved: PlanPoint[] = [];
  sorted.forEach((p, i) => {
    const value = roundM(first[axis] + i * step);
    if (value !== p[axis]) moved.push({ ...p, [axis]: value });
  });
  return moved;
}

// ---- arrange ------------------------------------------------------------------------------

function centroid(items: readonly PlanPoint[]): Vec2 {
  const sum = items.reduce((acc, p) => ({ x: acc.x + p.x, y: acc.y + p.y }), { x: 0, y: 0 });
  return { x: sum.x / items.length, y: sum.y / items.length };
}

export interface LineOptions {
  /** Distance between neighbouring fixtures (meters). */
  spacing: number;
  /** Direction of the line, degrees counter-clockwise from +x (0 = left to right). */
  angleDeg: number;
}

/** Items in selection order on a straight line centred on their centroid. */
export function arrangeLine(items: readonly PlanPoint[], options: LineOptions): PlanPoint[] {
  if (items.length === 0) return [];
  const c = centroid(items);
  const r = (options.angleDeg * Math.PI) / 180;
  const dx = Math.cos(r) * options.spacing;
  const dy = Math.sin(r) * options.spacing;
  const mid = (items.length - 1) / 2;
  return items.map((p, i) => ({
    id: p.id,
    x: roundM(c.x + (i - mid) * dx),
    y: roundM(c.y + (i - mid) * dy),
  }));
}

export interface ArcOptions {
  radius: number;
  /** Angle of the first fixture, degrees counter-clockwise from +x. */
  startDeg: number;
  /** Total angle covered; the last fixture sits at `startDeg + sweepDeg`. */
  sweepDeg: number;
}

/** Items in selection order on a circular arc around their centroid. */
export function arrangeArc(items: readonly PlanPoint[], options: ArcOptions): PlanPoint[] {
  if (items.length === 0) return [];
  const c = centroid(items);
  const n = items.length;
  return items.map((p, i) => {
    const t = n === 1 ? 0.5 : i / (n - 1);
    const a = ((options.startDeg + options.sweepDeg * t) * Math.PI) / 180;
    return {
      id: p.id,
      x: roundM(c.x + Math.cos(a) * options.radius),
      y: roundM(c.y + Math.sin(a) * options.radius),
    };
  });
}

export interface GridOptions {
  columns: number;
  spacingX: number;
  spacingY: number;
}

/**
 * Items in selection order, row by row from the top-left corner of their bounding box (rows
 * go downstage), `columns` per row.
 */
export function arrangeGrid(items: readonly PlanPoint[], options: GridOptions): PlanPoint[] {
  const bounds = boundsOf(items);
  if (!bounds) return [];
  const columns = Math.max(1, Math.floor(options.columns));
  return items.map((p, i) => ({
    id: p.id,
    x: roundM(bounds.minX + (i % columns) * options.spacingX),
    y: roundM(bounds.maxY - Math.floor(i / columns) * options.spacingY),
  }));
}

// ---- background calibration ---------------------------------------------------------------

export interface PlacedBackground {
  x: number;
  y: number;
  widthM: number;
  heightM: number;
}

/**
 * Rescale a background so that the two clicked points `a` and `b` (plan coordinates) are
 * `realMeters` apart. The aspect ratio is kept and the image grows or shrinks around `a`, so
 * the feature under the first click stays put. Returns `null` for a degenerate pick.
 */
export function calibrateBackground(
  background: PlacedBackground,
  a: Vec2,
  b: Vec2,
  realMeters: number,
): PlacedBackground | null {
  const measured = distance(a, b);
  if (!(measured > 1e-6) || !(realMeters > 0)) return null;
  const factor = realMeters / measured;
  return {
    widthM: roundM(background.widthM * factor),
    heightM: roundM(background.heightM * factor),
    x: roundM(a.x + (background.x - a.x) * factor),
    y: roundM(a.y + (background.y - a.y) * factor),
  };
}
