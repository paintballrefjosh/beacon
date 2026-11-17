/**
 * Plan geometry: the viewport transform between plan (world) coordinates and screen pixels,
 * and the small vector helpers the 2D plan uses. Everything here is pure.
 *
 * World coordinates are meters with the origin at downstage centre, +x to audience-right and
 * +y upstage (see `venuePlanSchema` in `@beacon/core`). The plan is drawn top-down with upstage
 * at the top, so screen y is the negative of world y.
 */

export interface Vec2 {
  x: number;
  y: number;
}

export interface Rect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/** Screen position of the world origin (CSS pixels) and the zoom in pixels per meter. */
export interface View {
  /** Screen x of world x = 0. */
  x: number;
  /** Screen y of world y = 0. */
  y: number;
  /** Pixels per meter. */
  scale: number;
}

export const MIN_SCALE = 2;
export const MAX_SCALE = 600;

export function worldToScreen(view: View, point: Vec2): Vec2 {
  return { x: view.x + point.x * view.scale, y: view.y - point.y * view.scale };
}

export function screenToWorld(view: View, point: Vec2): Vec2 {
  return { x: (point.x - view.x) / view.scale, y: (view.y - point.y) / view.scale };
}

export function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

/** Zoom by `factor`, keeping the world point under `anchor` (screen px) where it is. */
export function zoomAt(view: View, anchor: Vec2, factor: number): View {
  const scale = clampScale(view.scale * factor);
  const ratio = scale / view.scale;
  return {
    scale,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
}

export function panBy(view: View, dx: number, dy: number): View {
  return { ...view, x: view.x + dx, y: view.y + dy };
}

/** The smallest rectangle containing every point, or `null` for none. */
export function boundsOf(points: readonly Vec2[]): Rect | null {
  const first = points[0];
  if (!first) return null;
  const rect: Rect = { minX: first.x, minY: first.y, maxX: first.x, maxY: first.y };
  for (const p of points) {
    if (p.x < rect.minX) rect.minX = p.x;
    if (p.x > rect.maxX) rect.maxX = p.x;
    if (p.y < rect.minY) rect.minY = p.y;
    if (p.y > rect.maxY) rect.maxY = p.y;
  }
  return rect;
}

export function unionRects(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

/** A view that shows `world` centred in a `width` x `height` pixel area with `padding` pixels around. */
export function fitView(world: Rect, size: { width: number; height: number }, padding = 32): View {
  const w = Math.max(world.maxX - world.minX, 0.001);
  const h = Math.max(world.maxY - world.minY, 0.001);
  const availW = Math.max(size.width - 2 * padding, 10);
  const availH = Math.max(size.height - 2 * padding, 10);
  const scale = clampScale(Math.min(availW / w, availH / h));
  const cx = (world.minX + world.maxX) / 2;
  const cy = (world.minY + world.maxY) / 2;
  return {
    scale,
    x: size.width / 2 - cx * scale,
    y: size.height / 2 + cy * scale,
  };
}

/** The world rectangle visible in a `width` x `height` pixel area. */
export function visibleWorld(view: View, size: { width: number; height: number }): Rect {
  const a = screenToWorld(view, { x: 0, y: 0 });
  const b = screenToWorld(view, { x: size.width, y: size.height });
  return {
    minX: Math.min(a.x, b.x),
    maxX: Math.max(a.x, b.x),
    minY: Math.min(a.y, b.y),
    maxY: Math.max(a.y, b.y),
  };
}

export function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/** Round to a fixed number of decimals (default 1 mm) to keep positions free of float noise. */
export function roundM(value: number, decimals = 3): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** The unit vector a fixture with yaw `deg` faces (0 = downstage, counter-clockwise positive). */
export function facing(deg: number): Vec2 {
  const r = (deg * Math.PI) / 180;
  return { x: Math.sin(r), y: -Math.cos(r) };
}

/** Inverse of {@link facing}: the yaw (0..360) that makes a fixture face along `vector`. */
export function yawFromVector(vector: Vec2): number {
  const deg = (Math.atan2(vector.x, -vector.y) * 180) / Math.PI;
  return normalizeDeg(deg);
}

/** Wrap an angle into [0, 360). */
export function normalizeDeg(deg: number): number {
  return ((deg % 360) + 360) % 360;
}

/** A "nice" scale-bar length in meters for a bar of about `targetPx` pixels. */
export function niceScaleLength(scale: number, targetPx = 100): number {
  const raw = targetPx / scale;
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  const f = raw / base;
  const nice = f >= 5 ? 5 : f >= 2 ? 2 : 1;
  return nice * base;
}
