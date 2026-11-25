import { ROOM_OBJECT_DEFAULTS, ROOM_OBJECT_TYPES, roomObjectSchema } from '@beacon/core';
import type { RoomObject, RoomObjectType } from '@beacon/core';
import { Scene } from 'three';
import { PerspectiveCamera } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RoomObjectsLayer } from '../src/lib/viz/three/room-objects-layer.js';
import { buildRoomShape, shapeTriangles } from '../src/lib/viz/three/room-shapes.js';

function make(type: RoomObjectType, id: string, extra: Partial<RoomObject> = {}): RoomObject {
  const defaults = ROOM_OBJECT_DEFAULTS[type];
  const points =
    type === 'line'
      ? [
          { x: -1, y: 0 },
          { x: 1, y: 0 },
        ]
      : type === 'polyline'
        ? [
            { x: -1, y: 0 },
            { x: 0, y: 1 },
            { x: 1, y: 0 },
          ]
        : undefined;
  const parsed = roomObjectSchema.parse({
    id: '00000000-0000-4000-8000-000000000000',
    type,
    x: 1,
    y: 2,
    widthM: defaults.widthM,
    depthM: defaults.depthM,
    heightM: defaults.heightM,
    ...(defaults.elevationM !== undefined ? { elevationM: defaults.elevationM } : {}),
    ...(defaults.count !== undefined ? { count: defaults.count, spacingM: defaults.spacingM } : {}),
    ...(points ? { points } : {}),
    ...extra,
  });
  return { ...parsed, id } as RoomObject;
}

function mount() {
  const layer = new RoomObjectsLayer();
  const scene = new Scene();
  let renders = 0;
  layer.attach({
    scene,
    camera: new PerspectiveCamera(),
    requestRender: () => {
      renders++;
    },
  });
  return { layer, scene, renders: () => renders };
}

describe('room shapes', () => {
  it('builds a solid for every type that has one', () => {
    for (const type of ROOM_OBJECT_TYPES) {
      const shape = buildRoomShape(make(type, type));
      const triangles = shapeTriangles(shape);
      if (type === 'label') expect(triangles).toBe(0);
      else expect(triangles).toBeGreaterThan(0);
      expect(triangles).toBeLessThan(1500);
    }
  });

  it('puts a riser on the floor at its height and a truss at its elevation', () => {
    const riser = buildRoomShape(make('rectangle', 'a', { heightM: 0.4 }));
    riser.main!.computeBoundingBox();
    expect(riser.main!.boundingBox!.min.y).toBeCloseTo(0);
    expect(riser.main!.boundingBox!.max.y).toBeCloseTo(0.4);
    // A chair row has one chair per count.
    const few = shapeTriangles(buildRoomShape(make('chair-row', 'r', { count: 2 })));
    const many = shapeTriangles(buildRoomShape(make('chair-row', 'r', { count: 10 })));
    expect(many).toBeGreaterThan(few * 4);
  });
});

describe('RoomObjectsLayer', () => {
  // jsdom has no canvas; a context that accepts every drawing call is enough for name textures.
  beforeEach(() => {
    const base: Record<string, unknown> = { measureText: () => ({ width: 40 }) };
    const context = new Proxy(base, {
      get: (target, key) => target[key as string] ?? (() => undefined),
      set: () => true,
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      context as unknown as CanvasRenderingContext2D,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('places objects in three.js axes with their rotation and elevation', () => {
    const { layer } = mount();
    layer.setObjects([make('truss', 't', { x: 2, y: 4, elevationM: 5, rotationDeg: 90 })]);
    const [placed] = layer.placed();
    expect(placed!.position).toEqual([2, 5, -4]);
    expect(placed!.yaw).toBeCloseTo(Math.PI / 2);
  });

  it('merges each object into a few meshes and shows names as labels', () => {
    const { layer } = mount();
    layer.setObjects([
      make('drum-kit', 'd'),
      make('person', 'p', { name: 'Vocal 1' }),
      make('person', 'q', { name: 'Vocal 2' }),
      make('rectangle', 'r'),
    ]);
    const stats = layer.stats();
    expect(stats.objects).toBe(4);
    expect(stats.labels).toBe(2);
    expect(stats.meshes).toBeLessThanOrEqual(4 * 4);
  });

  it('rebuilds only what changed and drops what is gone', () => {
    const { layer } = mount();
    const a = make('rectangle', 'a');
    const b = make('piano', 'b');
    layer.setObjects([a, b]);
    const before = layer.placed();
    layer.setObjects([{ ...a, x: 7 }, b]);
    const after = layer.placed();
    expect(after.find((p) => p.id === 'a')!.position[0]).toBe(7);
    expect(after.find((p) => p.id === 'b')).toEqual(before.find((p) => p.id === 'b'));
    layer.setObjects([b]);
    expect(layer.stats().objects).toBe(1);
    layer.setObjects([]);
    expect(layer.stats()).toEqual({ objects: 0, meshes: 0, labels: 0, triangles: 0 });
  });

  it('hides names with the labels toggle and releases everything on dispose', () => {
    const { layer, scene } = mount();
    layer.setObjects([make('person', 'p', { name: 'Vocal 1' })]);
    layer.setLabels(false);
    let visible = 0;
    scene.traverse((node) => {
      if (node.name === 'room-label' && node.visible) visible++;
    });
    expect(visible).toBe(0);
    layer.dispose();
    expect(scene.children).toHaveLength(0);
    // Disposed layers ignore further updates.
    layer.setObjects([make('rectangle', 'a')]);
    expect(layer.stats().objects).toBe(0);
  });

  it('stays light with a few hundred objects', () => {
    const { layer } = mount();
    const list: RoomObject[] = [];
    const types: RoomObjectType[] = ['person', 'chair', 'rectangle', 'truss', 'drum-kit', 'piano'];
    for (let i = 0; i < 300; i++) list.push(make(types[i % types.length]!, `o${i}`, { x: i % 30 }));
    layer.setObjects(list);
    const stats = layer.stats();
    expect(stats.objects).toBe(300);
    expect(stats.meshes).toBeLessThanOrEqual(300 * 4);
    expect(stats.triangles).toBeLessThan(150_000);
  });
});
