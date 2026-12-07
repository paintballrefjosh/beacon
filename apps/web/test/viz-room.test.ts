import {
  beaconToGltf,
  fixtureBeamDirection,
  gltfToBeacon,
  rotationMatrix,
  sceneModelMatrix,
} from '@beacon/core';
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, Vector3 } from 'three';
import type { MeshStandardMaterial, Object3D } from 'three';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { ManualFrameClock } from '../src/lib/frame-clock.js';
import { beamDirection } from '../src/lib/viz/aim.js';
import { fixtureRotation, threeToVenue, venueToThree } from '../src/lib/viz/coords.js';
import type { RoomPlacement } from '../src/lib/viz/three/room-layer.js';
import { VisualizerScene } from '../src/lib/viz/three/visualizer-scene.js';
import type { RendererLike } from '../src/lib/viz/three/visualizer-scene.js';

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

function dir(rotation: { x: number; y: number; z: number }): Float64Array {
  const out = new Float64Array(3);
  beamDirection(out, fixtureRotation(rotation), 0, 0);
  return out;
}

describe('conventions shared with @beacon/core (SPEC 4.3)', () => {
  const rotations = [
    { x: 0, y: 0, z: 0 },
    { x: 180, y: 0, z: 0 },
    { x: 30, y: -20, z: 75 },
    { x: -90, y: 45, z: 180 },
  ];

  it('uses core rotationMatrix and the same beam direction', () => {
    for (const rotation of rotations) {
      expect(fixtureRotation(rotation)).toEqual(rotationMatrix(rotation));
      const want = fixtureBeamDirection(rotation);
      const got = dir(rotation);
      expect(got[0]).toBeCloseTo(want.x, 9);
      expect(got[1]).toBeCloseTo(want.y, 9);
      expect(got[2]).toBeCloseTo(want.z, 9);
    }
  });

  it('a hung fixture at rest points down, a floor-standing one (x = 180) points up', () => {
    const down = dir({ x: 0, y: 0, z: 0 });
    expect(down[2]).toBeCloseTo(-1, 9);
    const up = dir({ x: 180, y: 0, z: 0 });
    expect(up[2]).toBeCloseTo(1, 9);
  });

  it('maps axes with core beaconToGltf / gltfToBeacon', () => {
    expect(venueToThree(2, 5, 3)).toEqual([2, 3, -5]);
    const p = beaconToGltf({ x: 2, y: 5, z: 3 });
    expect([p.x, p.y, p.z]).toEqual([2, 3, -5]);
    const back = gltfToBeacon(p);
    expect([back.x, back.y, back.z]).toEqual([2, 5, 3]);
    expect(threeToVenue(2, 3, -5)).toEqual([2, 5, 3]);
  });
});

function fakeRenderer(): RendererLike {
  const canvas = document.createElement('canvas');
  return {
    domElement: canvas,
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    setClearColor: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  };
}

const placement = (over: Partial<RoomPlacement> = {}): RoomPlacement => ({
  modelId: '00000000-0000-4000-8000-000000000001',
  position: { x: 1, y: 2, z: 0 },
  rotationDeg: { x: 0, y: 0, z: 90 },
  scale: 2,
  units: 'm',
  upAxis: 'y',
  visible: true,
  ...over,
});

function room() {
  const geometry = new BoxGeometry(1, 1, 1);
  const material = new MeshBasicMaterial();
  const disposed = { geometry: 0, material: 0 };
  vi.spyOn(geometry, 'dispose').mockImplementation(() => void disposed.geometry++);
  vi.spyOn(material, 'dispose').mockImplementation(() => void disposed.material++);
  const object = new Group();
  object.add(new Mesh(geometry, material));
  return { object: object as Object3D, disposed };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('room model layer', () => {
  it('loads the model once, places it with core sceneModelMatrix, and disposes it', async () => {
    const loaded = room();
    const loadModel = vi.fn(() => Promise.resolve(loaded.object));
    const scene = new VisualizerScene({
      renderer: fakeRenderer(),
      clock: new ManualFrameClock(),
      controls: false,
      loadModel,
    });
    const model = placement();
    scene.setVenueScene({ model, floor: { visible: true } }, (id) => `/m/${id}`);
    await flush();
    expect(loadModel).toHaveBeenCalledWith(`/m/${model.modelId}`);
    const group = scene.scene.getObjectByName('room-model');
    expect(group?.children).toHaveLength(1);

    // The group's matrix is the core matrix for the y-up scene.
    group?.updateMatrixWorld(true);
    const expected = sceneModelMatrix(model, 'gltf');
    group?.matrix.elements.forEach((v, i) => expect(v).toBeCloseTo(expected[i] as number, 9));

    // Moving it does not reload; a hidden model is not drawn.
    scene.setVenueScene(
      {
        model: { ...model, position: { x: 5, y: 0, z: 0 }, visible: false },
        floor: { visible: true },
      },
      (id) => `/m/${id}`,
    );
    expect(loadModel).toHaveBeenCalledTimes(1);
    expect(group?.visible).toBe(false);
    expect(group?.matrix.elements[12]).toBeCloseTo(5, 9);

    // Removing the model, or the whole scene, frees its GPU resources.
    scene.setVenueScene({ floor: { visible: true } }, (id) => `/m/${id}`);
    expect(group?.children).toHaveLength(0);
    expect(loaded.disposed).toEqual({ geometry: 1, material: 1 });
    scene.dispose();
  });

  it('places a z-up file the way Beacon does: a point 1 m up in the file is 1 m above the floor', () => {
    const matrix = sceneModelMatrix(
      placement({
        upAxis: 'z',
        position: { x: 0, y: 0, z: 0 },
        rotationDeg: { x: 0, y: 0, z: 0 },
        scale: 1,
      }),
      'gltf',
    );
    // Beacon (0, 0, 1) -> glTF (0, 1, 0).
    const out = new Vector3(0, 0, 1).applyMatrix4(new Matrix4().fromArray(matrix));
    expect(out.y).toBeCloseTo(1, 9);
  });

  it('ignores a stale load and survives a failing one', async () => {
    const first = room();
    const second = room();
    let resolveFirst: (o: Object3D) => void = () => undefined;
    const loadModel = vi
      .fn<(url: string) => Promise<Object3D>>()
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(() => Promise.resolve(second.object))
      .mockImplementationOnce(() => Promise.reject(new Error('404')));
    const scene = new VisualizerScene({
      renderer: fakeRenderer(),
      clock: new ManualFrameClock(),
      controls: false,
      loadModel,
    });
    const url = (id: string) => `/m/${id}`;
    scene.setVenueScene({ model: placement(), floor: { visible: true } }, url);
    scene.setVenueScene(
      {
        model: placement({ modelId: '00000000-0000-4000-8000-000000000002' }),
        floor: { visible: true },
      },
      url,
    );
    await flush();
    resolveFirst(first.object);
    await flush();
    // The first (stale) file was thrown away, the second one is shown.
    expect(first.disposed).toEqual({ geometry: 1, material: 1 });
    expect(scene.scene.getObjectByName('room-model')?.children).toHaveLength(1);

    const errors: unknown[] = [];
    scene.room.onError((e) => errors.push(e));
    scene.setVenueScene(
      {
        model: placement({ modelId: '00000000-0000-4000-8000-000000000003' }),
        floor: { visible: true },
      },
      url,
    );
    await flush();
    expect(errors).toHaveLength(1);
    expect(scene.scene.getObjectByName('room-model')?.children).toHaveLength(0);
    scene.dispose();
    expect(second.disposed).toEqual({ geometry: 1, material: 1 });
  });

  it('honours floor visibility and color (the house floor and the stage decks)', () => {
    const scene = new VisualizerScene({
      renderer: fakeRenderer(),
      clock: new ManualFrameClock(),
      controls: false,
    });
    scene.setPlan({ widthM: 10, depthM: 8, gridM: 0.5 }, null);
    scene.setRoomObjects([
      {
        id: '00000000-0000-4000-8000-0000000000a1' as never,
        type: 'stage',
        name: '',
        x: 0,
        y: 4,
        widthM: 10,
        depthM: 8,
        heightM: 0,
        rotationDeg: 0,
        locked: false,
        order: 0,
      },
    ]);
    const deck = () => scene.scene.getObjectByName('room-stage') as Group;
    const deckColor = () =>
      ((deck().children[0] as Mesh).material as MeshStandardMaterial).color.getHexString();
    expect(deck().visible).toBe(true);
    // Lighter than the near-black floor, with an outline, so it reads in the dark view.
    expect(deckColor()).toBe('3a4552');
    expect(deck().getObjectByName('stage-outline')).toBeDefined();
    expect(scene.scene.getObjectByName('house-floor')).toBeDefined();
    scene.setVenueScene({ floor: { visible: true, color: '#336699' } }, (id) => id);
    expect(deckColor()).toBe('336699');
    scene.setVenueScene({ floor: { visible: false } }, (id) => id);
    expect(deck().visible).toBe(false);
    expect(scene.scene.getObjectByName('house-floor')).toBeUndefined();
    scene.setVenueScene({ floor: { visible: true } }, (id) => id);
    expect(deck().visible).toBe(true);
    scene.dispose();
  });

  it('draws no stage of its own: the deck and the captions are room objects', () => {
    const scene = new VisualizerScene({
      renderer: fakeRenderer(),
      clock: new ManualFrameClock(),
      controls: false,
    });
    scene.setPlan({ widthM: 10, depthM: 8, gridM: 0.5 }, null);
    expect(scene.scene.getObjectByName('stage-deck')).toBeUndefined();
    expect(scene.scene.getObjectByName('floor-label')).toBeUndefined();
    expect(scene.roomObjects.stats().objects).toBe(0);
    scene.dispose();
  });
});
