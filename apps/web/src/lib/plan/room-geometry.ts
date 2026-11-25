import { ROOM_LINE_TYPES, ROOM_OBJECT_DEFAULTS, normalizeRoomObject } from '@beacon/core';
import type { RoomObject, RoomObjectType } from '@beacon/core';
import { normalizeDeg } from './geometry.js';
import type { Rect, Vec2 } from './geometry.js';

/**
 * Geometry of room objects on the plan (SPEC §10.2). Everything here is pure and works in plan
 * meters. An object has a centre, a size along its own axes and a counter-clockwise rotation
 * (`rotationDeg`, as seen from above); "local" coordinates are relative to the centre and
 * unrotated: local +x is the object's right, local +y its back (upstage at rotation 0).
 */

/** The fields of a room object that placing, drawing and editing deal with. */
export type RoomShape = Pick<
  RoomObject,
  'type' | 'x' | 'y' | 'widthM' | 'depthM' | 'rotationDeg' | 'points' | 'count' | 'spacingM'
>;

const rad = (deg: number): number => (deg * Math.PI) / 180;

/** World point to the object's local frame. */
export function toLocal(object: Pick<RoomObject, 'x' | 'y' | 'rotationDeg'>, p: Vec2): Vec2 {
  const r = rad(-object.rotationDeg);
  const dx = p.x - object.x;
  const dy = p.y - object.y;
  return { x: dx * Math.cos(r) - dy * Math.sin(r), y: dx * Math.sin(r) + dy * Math.cos(r) };
}

/** Local point to the world. */
export function toWorld(object: Pick<RoomObject, 'x' | 'y' | 'rotationDeg'>, p: Vec2): Vec2 {
  const r = rad(object.rotationDeg);
  return {
    x: object.x + p.x * Math.cos(r) - p.y * Math.sin(r),
    y: object.y + p.x * Math.sin(r) + p.y * Math.cos(r),
  };
}

export const isLine = (type: RoomObjectType): boolean => ROOM_LINE_TYPES.includes(type);

/** Smallest size an object may be resized to (m). */
export const MIN_SIZE_M = 0.05;

/** Distance from `p` to the segment `a`-`b`. */
export function distanceToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/**
 * Is the world point `p` on the object? `minHalfM` is the smallest half size a thin object is
 * treated as having, so a pipe or a line stays easy to hit at any zoom.
 */
export function hitObject(object: RoomObject, p: Vec2, minHalfM: number): boolean {
  const local = toLocal(object, p);
  if (isLine(object.type) && object.points) {
    const pts = object.points;
    for (let i = 0; i + 1 < pts.length; i++) {
      if (distanceToSegment(local, pts[i] as Vec2, pts[i + 1] as Vec2) <= minHalfM) return true;
    }
    return false;
  }
  const hw = Math.max(object.widthM / 2, minHalfM);
  const hd = Math.max(object.depthM / 2, minHalfM);
  if (object.type === 'ellipse' || object.type === 'person') {
    return (local.x / hw) ** 2 + (local.y / hd) ** 2 <= 1;
  }
  return Math.abs(local.x) <= hw && Math.abs(local.y) <= hd;
}

/** The topmost object under `p` (objects are in drawing order, back to front). */
export function hitTopmost(
  objects: readonly RoomObject[],
  p: Vec2,
  minHalfM: number,
): RoomObject | null {
  for (let i = objects.length - 1; i >= 0; i--) {
    const object = objects[i] as RoomObject;
    if (hitObject(object, p, minHalfM)) return object;
  }
  return null;
}

/** The world-aligned box around an object, rotation included. */
export function objectBounds(object: RoomObject): Rect {
  const local: Vec2[] =
    isLine(object.type) && object.points
      ? [...object.points]
      : [
          { x: -object.widthM / 2, y: -object.depthM / 2 },
          { x: object.widthM / 2, y: -object.depthM / 2 },
          { x: object.widthM / 2, y: object.depthM / 2 },
          { x: -object.widthM / 2, y: object.depthM / 2 },
        ];
  const world = local.map((p) => toWorld(object, p));
  return {
    minX: Math.min(...world.map((p) => p.x)),
    maxX: Math.max(...world.map((p) => p.x)),
    minY: Math.min(...world.map((p) => p.y)),
    maxY: Math.max(...world.map((p) => p.y)),
  };
}

/** Ids of the objects whose centre lies in `rect` (world coordinates). */
export function objectsInRect(objects: readonly RoomObject[], rect: Rect): string[] {
  return objects
    .filter((o) => o.x >= rect.minX && o.x <= rect.maxX && o.y >= rect.minY && o.y <= rect.maxY)
    .map((o) => o.id);
}

// ---- handles ---------------------------------------------------------------------------------

/** A resize handle: which edges it moves, as -1 / 0 / +1 along the local x and y axes. */
export interface ResizeHandle {
  id: string;
  sx: -1 | 0 | 1;
  sy: -1 | 0 | 1;
}

export const RESIZE_HANDLES: readonly ResizeHandle[] = [
  { id: 'nw', sx: -1, sy: 1 },
  { id: 'n', sx: 0, sy: 1 },
  { id: 'ne', sx: 1, sy: 1 },
  { id: 'e', sx: 1, sy: 0 },
  { id: 'se', sx: 1, sy: -1 },
  { id: 's', sx: 0, sy: -1 },
  { id: 'sw', sx: -1, sy: -1 },
  { id: 'w', sx: -1, sy: 0 },
];

/** Which resize handles an object offers (none for a label, whose size is its text size). */
export function resizeHandlesFor(object: RoomObject): readonly ResizeHandle[] {
  if (isLine(object.type) || object.type === 'label') return [];
  // A chair row is as long as it has chairs: it resizes along its length and in depth only.
  if (object.type === 'chair-row')
    return RESIZE_HANDLES.filter((h) => h.id !== 'n' && h.id !== 's');
  return RESIZE_HANDLES;
}

/** World position of a resize handle. */
export function handlePoint(object: RoomObject, handle: ResizeHandle): Vec2 {
  return toWorld(object, {
    x: (handle.sx * object.widthM) / 2,
    y: (handle.sy * object.depthM) / 2,
  });
}

/** Distance (in screen pixels) from the top edge to the rotation handle. */
export const ROTATE_HANDLE_PX = 26;

/** World position of the rotation handle: above the object's back edge, along its own +y. */
export function rotateHandlePoint(object: RoomObject, scale: number): Vec2 {
  const extra = ROTATE_HANDLE_PX / scale;
  return toWorld(object, { x: 0, y: object.depthM / 2 + extra });
}

/** World position of every vertex of a line or polyline. */
export function vertexPoints(object: RoomObject): Vec2[] {
  return (object.points ?? []).map((p) => toWorld(object, p));
}

/**
 * The object resized by dragging `handle` to the world point `pointer`: the opposite edge or
 * corner stays where it is. A chair row keeps whole chairs (its width snaps to its count).
 */
export function resizeObject(object: RoomObject, handle: ResizeHandle, pointer: Vec2): RoomObject {
  const p = toLocal(object, pointer);
  const hw = object.widthM / 2;
  const hd = object.depthM / 2;
  let minX = -hw;
  let maxX = hw;
  let minY = -hd;
  let maxY = hd;
  if (handle.sx === 1) maxX = Math.max(p.x, minX + MIN_SIZE_M);
  if (handle.sx === -1) minX = Math.min(p.x, maxX - MIN_SIZE_M);
  if (handle.sy === 1) maxY = Math.max(p.y, minY + MIN_SIZE_M);
  if (handle.sy === -1) minY = Math.min(p.y, maxY - MIN_SIZE_M);

  let next: RoomObject = object;
  if (object.type === 'chair-row') {
    const spacing = object.spacingM ?? ROOM_OBJECT_DEFAULTS['chair-row'].spacingM ?? 0.55;
    const count = Math.max(1, Math.min(200, Math.round((maxX - minX) / spacing)));
    next = { ...object, count };
    const width = count * spacing;
    if (handle.sx === 1) maxX = minX + width;
    else if (handle.sx === -1) minX = maxX - width;
  }
  const centre = toWorld(object, { x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
  return normalizeRoomObject({
    ...next,
    x: centre.x,
    y: centre.y,
    widthM: maxX - minX,
    depthM: maxY - minY,
  });
}

/**
 * The rotation that turns the object's back (+y) toward `pointer` (a world point), optionally in
 * `stepDeg` steps. Returned in (-180, 180].
 */
export function rotationToward(
  object: Pick<RoomObject, 'x' | 'y'>,
  pointer: Vec2,
  stepDeg = 0,
): number {
  const dx = pointer.x - object.x;
  const dy = pointer.y - object.y;
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI - 90;
  if (stepDeg > 0) deg = Math.round(deg / stepDeg) * stepDeg;
  return wrapDeg(deg);
}

/** An angle in (-180, 180]. */
export function wrapDeg(deg: number): number {
  const n = normalizeDeg(deg);
  return n > 180 ? n - 360 : n;
}

/** Rotate points `about` a centre by `deg` (counter-clockwise). */
export function rotatePoint(p: Vec2, about: Vec2, deg: number): Vec2 {
  const r = rad(deg);
  const dx = p.x - about.x;
  const dy = p.y - about.y;
  return {
    x: about.x + dx * Math.cos(r) - dy * Math.sin(r),
    y: about.y + dx * Math.sin(r) + dy * Math.cos(r),
  };
}

/** The object with vertex `index` of its line dragged to world point `pointer`. */
export function moveVertex(object: RoomObject, index: number, pointer: Vec2): RoomObject {
  const world = vertexPoints(object);
  world[index] = pointer;
  return lineFromWorldPoints(object, world);
}

/** A line or polyline object through `world` points (centre at the middle of their box). */
export function lineFromWorldPoints<T extends RoomShape>(base: T, world: readonly Vec2[]): T {
  const xs = world.map((p) => p.x);
  const ys = world.map((p) => p.y);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  return normalizeRoomObject({
    ...base,
    x: cx,
    y: cy,
    rotationDeg: 0,
    points: world.map((p) => ({ x: p.x - cx, y: p.y - cy })),
  } as never);
}

// ---- drawing a new object -------------------------------------------------------------------

export interface DrawnShape {
  x: number;
  y: number;
  widthM: number;
  depthM: number;
  rotationDeg: number;
  points?: { x: number; y: number }[];
  count?: number;
  spacingM?: number;
}

/** Drags shorter than this (m) place the default size instead. */
export const MIN_DRAG_M = 0.15;

const BAR_TYPES: readonly RoomObjectType[] = ['truss', 'batten', 'pipe', 'screen', 'chair-row'];

/**
 * The geometry of a shape of `type` dragged from `a` to `b` (world points):
 *  - rectangles and ellipses fill the dragged box;
 *  - trusses, battens, pipes, screens and chair rows run from `a` to `b` (a chair row gets as many
 *    chairs as fit);
 *  - lines go from `a` to `b`.
 * A press without a drag (or a very short one) gives the default size centred on `a`.
 */
export function shapeFromDrag(type: RoomObjectType, a: Vec2, b: Vec2): DrawnShape {
  const defaults = ROOM_OBJECT_DEFAULTS[type];
  const length = Math.hypot(b.x - a.x, b.y - a.y);
  const click = length < MIN_DRAG_M;
  if (type === 'line') {
    const to = click ? { x: a.x + defaults.widthM, y: a.y } : b;
    return line([a, to]);
  }
  if (BAR_TYPES.includes(type)) {
    const to = click ? { x: a.x + defaults.widthM, y: a.y } : b;
    const len = Math.max(Math.hypot(to.x - a.x, to.y - a.y), 0.3);
    const shape: DrawnShape = {
      x: (a.x + to.x) / 2,
      y: (a.y + to.y) / 2,
      widthM: len,
      depthM: defaults.depthM,
      rotationDeg: wrapDeg((Math.atan2(to.y - a.y, to.x - a.x) * 180) / Math.PI),
    };
    if (type === 'chair-row') {
      const spacing = defaults.spacingM ?? 0.55;
      const count = Math.max(1, Math.min(200, Math.round(len / spacing)));
      return { ...shape, count, spacingM: spacing, widthM: count * spacing };
    }
    return shape;
  }
  if (click) {
    return { x: a.x, y: a.y, widthM: defaults.widthM, depthM: defaults.depthM, rotationDeg: 0 };
  }
  const w = Math.max(Math.abs(b.x - a.x), MIN_SIZE_M);
  const d = Math.max(Math.abs(b.y - a.y), MIN_SIZE_M);
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    widthM: w,
    depthM: d,
    rotationDeg: 0,
  };
}

function line(world: readonly Vec2[]): DrawnShape {
  const shape = lineFromWorldPoints<RoomShape>(
    { type: 'polyline' as const, x: 0, y: 0, widthM: 1, depthM: 1, rotationDeg: 0 },
    world,
  );
  return {
    x: shape.x,
    y: shape.y,
    widthM: shape.widthM,
    depthM: shape.depthM,
    rotationDeg: 0,
    ...(shape.points ? { points: shape.points } : {}),
  };
}

/** A polyline shape through the clicked world points. */
export function polylineFromPoints(world: readonly Vec2[]): DrawnShape {
  return line(world);
}

/** Snap a world point to a grid. */
export function snapPoint(p: Vec2, grid: number): Vec2 {
  if (!(grid > 0)) return p;
  return { x: Math.round(p.x / grid) * grid, y: Math.round(p.y / grid) * grid };
}

// ---- ordering and naming --------------------------------------------------------------------

/** Move `ids` in front of everything (`'front'`) or behind it (`'back'`); new `order` values. */
export function reorder(
  objects: readonly RoomObject[],
  ids: readonly string[],
  where: 'front' | 'back' | 'forward' | 'backward',
): { id: string; order: number }[] {
  const chosen = new Set(ids);
  const sorted = [...objects].sort((a, b) => a.order - b.order);
  if (where === 'front' || where === 'back') {
    const orders = sorted.map((o) => o.order);
    const edge = where === 'front' ? Math.max(...orders) : Math.min(...orders);
    const picked = sorted.filter((o) => chosen.has(o.id));
    return picked.map((o, i) => ({
      id: o.id,
      order: where === 'front' ? edge + 1 + i : edge - picked.length + i,
    }));
  }
  // One step: each chosen object swaps places with its unchosen neighbour in that direction.
  const list = [...sorted];
  const step = where === 'forward' ? 1 : -1;
  const indices = list
    .map((o, i) => (chosen.has(o.id) ? i : -1))
    .filter((i) => i >= 0)
    .sort((a, b) => (step === 1 ? b - a : a - b));
  for (const i of indices) {
    const j = i + step;
    if (j < 0 || j >= list.length || chosen.has((list[j] as RoomObject).id)) continue;
    const swapped = list[j] as RoomObject;
    list[j] = list[i] as RoomObject;
    list[i] = swapped;
  }
  const base = (sorted[0] as RoomObject).order;
  return list.flatMap((o, i) => (o.order === base + i ? [] : [{ id: o.id, order: base + i }]));
}

/** The next free "Person 3"-style name among the existing names. */
export function nextName(base: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((n) => n.toLowerCase()));
  for (let n = 1; n < 10_000; n++) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

/** Width of a text label for `text` at text size `sizeM` (meters), a rough but stable estimate. */
export function labelWidth(text: string, sizeM: number): number {
  return Math.max(0.5, Math.round(Math.max(text.length, 1) * sizeM * 0.58 * 100) / 100);
}
