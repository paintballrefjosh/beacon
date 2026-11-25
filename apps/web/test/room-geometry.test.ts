import { ROOM_OBJECT_DEFAULTS, roomObjectSchema } from '@beacon/core';
import type { RoomObject } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  RESIZE_HANDLES,
  hitObject,
  hitTopmost,
  labelWidth,
  nextName,
  objectBounds,
  objectsInRect,
  reorder,
  resizeObject,
  rotationToward,
  shapeFromDrag,
  snapPoint,
  toLocal,
  toWorld,
  wrapDeg,
} from '../src/lib/plan/room-geometry.js';

function make(
  partial: Omit<Partial<RoomObject>, 'id'> & { id: string; type: RoomObject['type'] },
): RoomObject {
  const defaults = ROOM_OBJECT_DEFAULTS[partial.type];
  const { id, ...rest } = partial;
  const parsed = roomObjectSchema.parse({
    id: '00000000-0000-4000-8000-000000000000',
    x: 0,
    y: 0,
    widthM: defaults.widthM,
    depthM: defaults.depthM,
    heightM: defaults.heightM,
    order: 0,
    ...rest,
  });
  return { ...parsed, id: id as RoomObject['id'] };
}

describe('room geometry', () => {
  it('converts between world and local with rotation', () => {
    const o = { x: 2, y: 3, rotationDeg: 90 };
    const w = toWorld(o, { x: 1, y: 0 });
    expect(w.x).toBeCloseTo(2);
    expect(w.y).toBeCloseTo(4);
    const back = toLocal(o, w);
    expect(back.x).toBeCloseTo(1);
    expect(back.y).toBeCloseTo(0);
  });

  it('hits rotated rectangles, round people, and thin pipes at any zoom', () => {
    const riser = make({ id: 'a', type: 'rectangle', widthM: 4, depthM: 1, rotationDeg: 90 });
    expect(hitObject(riser, { x: 0, y: 1.9 }, 0)).toBe(true);
    expect(hitObject(riser, { x: 1.9, y: 0 }, 0)).toBe(false);
    const person = make({ id: 'p', type: 'person', widthM: 1, depthM: 1 });
    expect(hitObject(person, { x: 0.45, y: 0.45 }, 0)).toBe(false);
    expect(hitObject(person, { x: 0.3, y: 0.3 }, 0)).toBe(true);
    const pipe = make({ id: 'q', type: 'pipe', y: 5 });
    expect(hitObject(pipe, { x: 0, y: 5.2 }, 0)).toBe(false);
    expect(hitObject(pipe, { x: 0, y: 5.2 }, 0.3)).toBe(true);
  });

  it('picks the topmost of overlapping objects', () => {
    const back = make({ id: 'back', type: 'rectangle', order: 0 });
    const front = make({ id: 'front', type: 'rectangle', order: 1 });
    expect(hitTopmost([back, front], { x: 0, y: 0 }, 0)?.id).toBe('front');
    expect(hitTopmost([back, front], { x: 50, y: 0 }, 0)).toBeNull();
  });

  it('bounds follow rotation and box select takes centres', () => {
    const bar = make({
      id: 'b',
      type: 'truss',
      x: 1,
      y: 1,
      widthM: 4,
      depthM: 0.4,
      rotationDeg: 90,
    });
    const bounds = objectBounds(bar);
    expect(bounds.maxY - bounds.minY).toBeCloseTo(4);
    expect(bounds.maxX - bounds.minX).toBeCloseTo(0.4);
    expect(objectsInRect([bar], { minX: 0, maxX: 2, minY: 0, maxY: 2 })).toEqual(['b']);
    expect(objectsInRect([bar], { minX: 5, maxX: 6, minY: 0, maxY: 2 })).toEqual([]);
  });

  it('resizes with the opposite edge fixed', () => {
    const riser = make({ id: 'a', type: 'rectangle', widthM: 4, depthM: 2 });
    const east = RESIZE_HANDLES.find((h) => h.sx === 1 && h.sy === 0)!;
    const next = resizeObject(riser, east, { x: 4, y: 0 });
    expect(next.widthM).toBeCloseTo(6);
    expect(next.x).toBeCloseTo(1);
    expect(next.depthM).toBeCloseTo(2);
  });

  it('keeps whole chairs when a row is resized', () => {
    const row = make({ id: 'r', type: 'chair-row', count: 8, spacingM: 0.5, widthM: 4 });
    const east = RESIZE_HANDLES.find((h) => h.sx === 1 && h.sy === 0)!;
    const next = resizeObject(row, east, { x: 3.1, y: 0 });
    expect(next.count).toBe(10);
    expect(next.widthM).toBeCloseTo(5);
  });

  it('rotates toward the pointer, optionally in steps', () => {
    expect(rotationToward({ x: 0, y: 0 }, { x: 0, y: 5 })).toBeCloseTo(0);
    expect(rotationToward({ x: 0, y: 0 }, { x: -5, y: 0 })).toBeCloseTo(90);
    expect(rotationToward({ x: 0, y: 0 }, { x: 5, y: 1 }, 15) % 15).toBeCloseTo(0);
    expect(wrapDeg(270)).toBe(-90);
  });

  it('sizes dragged shapes by type', () => {
    const rect = shapeFromDrag('rectangle', { x: 0, y: 0 }, { x: 4, y: 2 });
    expect(rect).toMatchObject({ x: 2, y: 1, widthM: 4, depthM: 2, rotationDeg: 0 });
    const click = shapeFromDrag('person', { x: 1, y: 1 }, { x: 1, y: 1 });
    expect(click.widthM).toBe(ROOM_OBJECT_DEFAULTS.person.widthM);
    const truss = shapeFromDrag('truss', { x: 0, y: 5 }, { x: 0, y: 11 });
    expect(truss.widthM).toBeCloseTo(6);
    expect(truss.rotationDeg).toBeCloseTo(90);
    const row = shapeFromDrag('chair-row', { x: 0, y: 0 }, { x: 5.5, y: 0 });
    expect(row.count).toBe(10);
    const line = shapeFromDrag('line', { x: 0, y: 0 }, { x: 3, y: 4 });
    expect(line.points).toHaveLength(2);
    expect(line.rotationDeg).toBe(0);
  });

  it('snaps to the grid and names things in order', () => {
    expect(snapPoint({ x: 1.26, y: -0.4 }, 0.5)).toEqual({ x: 1.5, y: -0.5 });
    expect(snapPoint({ x: 1.26, y: -0.4 }, 0)).toEqual({ x: 1.26, y: -0.4 });
    expect(nextName('Vocal', ['Vocal 1', 'vocal 2'])).toBe('Vocal 3');
    expect(labelWidth('Stage', 0.5)).toBeGreaterThan(labelWidth('A', 0.5) - 0.001);
  });

  it('reorders to the front, back, and one step', () => {
    const list = ['a', 'b', 'c'].map((id, i) => make({ id, type: 'rectangle', order: i }));
    const front = reorder(list, ['a'], 'front');
    expect(front).toEqual([{ id: 'a', order: 3 }]);
    const back = reorder(list, ['c'], 'back');
    expect(back[0]!.order).toBeLessThan(0);
    const forward = reorder(list, ['a'], 'forward');
    expect(forward).toEqual([
      { id: 'b', order: 0 },
      { id: 'a', order: 1 },
    ]);
    expect(reorder(list, ['c'], 'forward')).toEqual([]);
  });
});
