import type { FixtureId } from '@beacon/core';
import { BufferGeometry, Material, Mesh, Texture, Vector3 } from 'three';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManualFrameClock } from '../src/lib/frame-clock.js';
import { FixtureLookStore } from '../src/lib/plan/look-store.js';
import type { VisualInput } from '../src/lib/plan/visual.js';
import { beamDirection, resolveAim } from '../src/lib/viz/aim.js';
import { threeToVenue } from '../src/lib/viz/coords.js';
import { toVizFixture } from '../src/lib/viz/fixture-model.js';
import type { VizFixture } from '../src/lib/viz/fixture-model.js';
import { SEGMENTS } from '../src/lib/viz/three/fixture-layer.js';
import { VisualizerScene } from '../src/lib/viz/three/visualizer-scene.js';
import type { RendererLike } from '../src/lib/viz/three/visualizer-scene.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

/** A renderer that draws nothing: three.js objects and the scene logic still run for real. */
function fakeRenderer() {
  const canvas = document.createElement('canvas');
  canvas.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) as DOMRect;
  const renderer = {
    domElement: canvas,
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    setClearColor: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  } satisfies RendererLike;
  return renderer;
}

const mover = makeProfile(['Dimmer', 'Pan', 'Tilt', 'Zoom', 'ColorAdd_R']);
const moverProfile = {
  ...mover,
  physical: { panRangeDeg: 540, tiltRangeDeg: 270, beamAngleDeg: [10, 50] as [number, number] },
};
const par = makeProfile(['Dimmer', 'ColorAdd_R']);

interface Rig {
  scene: VisualizerScene;
  renderer: ReturnType<typeof fakeRenderer>;
  clock: ManualFrameClock;
  store: FixtureLookStore;
  fixtures: VizFixture[];
}

function build(fixtures: VizFixture[], options: { controls?: boolean } = {}): Rig {
  const renderer = fakeRenderer();
  const clock = new ManualFrameClock();
  const scene = new VisualizerScene({ renderer, clock, controls: options.controls ?? false });
  const store = new FixtureLookStore();
  scene.setSize(800, 600, 2);
  scene.setPlan({ widthM: 20, depthM: 12, gridM: 0.5 }, null);
  scene.setFixtures(fixtures);
  scene.bindStore(store);
  return { scene, renderer, clock, store, fixtures };
}

const visual = (fixtureId: FixtureId, over: Partial<VisualInput> = {}): VisualInput => ({
  fixtureId,
  intensity: 1,
  color: { r: 1, g: 0, b: 0 },
  ...over,
});

/** Step frames until the loop goes idle (or `max` frames). */
function settle(clock: ManualFrameClock, max = 200): number {
  let frames = 0;
  while (clock.pending > 0 && frames < max) {
    clock.tick(16);
    frames++;
  }
  return frames;
}

const parFixture = makeFixture(par, 1, { position: { x: 2, y: 3, z: 6 } });
const moverFixture = makeFixture(moverProfile, 2, {
  position: { x: -4, y: 8, z: 6.5 },
  rotation: { x: 0, y: 0, z: 0 },
});
const vizPar = toVizFixture(parFixture, par);
const vizMover = toVizFixture(moverFixture, moverProfile);

let rig: Rig;

// jsdom has no 2D canvas: the label and glow textures are skipped, as in a browser without one.
beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  rig?.scene.dispose();
});

describe('rendering on demand', () => {
  beforeEach(() => {
    rig = build([vizPar, vizMover]);
  });

  it('draws once for the first state, then nothing while nothing changes', () => {
    settle(rig.clock);
    expect(rig.renderer.render).toHaveBeenCalled();
    const calls = rig.renderer.render.mock.calls.length;
    expect(rig.clock.pending).toBe(0);
    rig.clock.tick(16);
    rig.clock.tick(16);
    expect(rig.renderer.render.mock.calls.length).toBe(calls);
  });

  it('shows the first look at once, then eases a changed look and goes idle again', () => {
    rig.store.replaceAll([visual(parFixture.id, { intensity: 0.2 }), visual(moverFixture.id)]);
    // The first look is applied as it is, before any frame.
    expect(rig.scene.applied().find((f) => f.number === 1)).toMatchObject({
      intensity: 0.2,
      color: [1, 0, 0],
      visible: true,
    });
    settle(rig.clock);
    const before = rig.renderer.render.mock.calls.length;
    rig.store.replaceAll([visual(parFixture.id, { intensity: 1 }), visual(moverFixture.id)]);
    expect(rig.clock.pending).toBe(1);
    const frames = settle(rig.clock);
    expect(frames).toBeGreaterThan(2);
    expect(rig.renderer.render.mock.calls.length).toBeGreaterThan(before);
    expect(rig.scene.applied().find((f) => f.number === 1)?.intensity).toBe(1);
    expect(rig.clock.pending).toBe(0);
  });

  it('does not wake up for an identical look (a periodic full event)', () => {
    rig.store.replaceAll([visual(parFixture.id)]);
    settle(rig.clock);
    const calls = rig.renderer.render.mock.calls.length;
    rig.store.replaceAll([visual(parFixture.id)]);
    expect(rig.clock.pending).toBe(0);
    rig.clock.tick(16);
    expect(rig.renderer.render.mock.calls.length).toBe(calls);
  });

  it('draws nothing while hidden and catches up when shown', () => {
    settle(rig.clock);
    rig.scene.setVisible(false);
    rig.store.replaceAll([visual(parFixture.id)]);
    expect(rig.clock.pending).toBe(0);
    const calls = rig.renderer.render.mock.calls.length;
    rig.clock.tick(16);
    expect(rig.renderer.render.mock.calls.length).toBe(calls);
    rig.scene.setVisible(true);
    expect(rig.clock.pending).toBe(1);
    settle(rig.clock);
    expect(rig.renderer.render.mock.calls.length).toBeGreaterThan(calls);
  });

  it('does not draw into a zero-sized canvas', () => {
    rig.scene.setSize(0, 0, 1);
    const calls = rig.renderer.render.mock.calls.length;
    rig.store.replaceAll([visual(parFixture.id)]);
    settle(rig.clock);
    expect(rig.renderer.render.mock.calls.length).toBe(calls);
  });

  it('caps the pixel ratio at 2 (1 in low quality)', () => {
    rig.scene.setSize(800, 600, 3);
    expect(rig.renderer.setPixelRatio).toHaveBeenLastCalledWith(2);
    rig.scene.setQuality('low');
    expect(rig.renderer.setPixelRatio).toHaveBeenLastCalledWith(1);
    rig.scene.setQuality('high');
    expect(rig.renderer.setPixelRatio).toHaveBeenLastCalledWith(2);
  });
});

describe('what is applied to the three.js objects', () => {
  beforeEach(() => {
    rig = build([vizPar, vizMover]);
  });

  const apply = (visuals: VisualInput[]) => {
    rig.store.replaceAll(visuals);
    settle(rig.clock);
  };
  const applied = (n: number) => {
    const found = rig.scene.applied().find((f) => f.number === n);
    if (!found) throw new Error(`no fixture ${n}`);
    return found;
  };

  it('is dark before any state arrives', () => {
    settle(rig.clock);
    expect(applied(1)).toMatchObject({ intensity: 0, visible: false });
    expect(rig.scene.fixtures.spotCenter(1)).toBeNull();
  });

  it('shows colour and intensity of the look', () => {
    apply([visual(parFixture.id, { intensity: 0.5, color: { r: 0, g: 0.25, b: 1 } })]);
    const f = applied(1);
    expect(f.visible).toBe(true);
    expect(f.intensity).toBe(0.5);
    // The look carries 8-bit colour (#rrggbb), as the plan does.
    expect(f.color[0]).toBe(0);
    expect(f.color[1]).toBeCloseTo(0.25, 2);
    expect(f.color[2]).toBe(1);
  });

  it('hides a black, dark or shutter-closed fixture and strobes', () => {
    apply([
      visual(parFixture.id, { color: { r: 0, g: 0, b: 0 } }),
      visual(moverFixture.id, { shutterClosed: true }),
    ]);
    expect(applied(1).visible).toBe(false);
    expect(applied(2).visible).toBe(false);
    apply([visual(parFixture.id, { intensity: 0 })]);
    expect(applied(1).visible).toBe(false);

    // A strobing fixture keeps the loop running and flashes.
    rig.store.replaceAll([visual(parFixture.id, { strobeHz: 5 })]);
    const seen = new Set<boolean>();
    for (let i = 0; i < 30; i++) {
      rig.clock.tick(25);
      seen.add(rig.scene.fixtures.spotCenter(1) !== null);
    }
    expect(seen).toEqual(new Set([true, false]));
    expect(rig.clock.pending).toBe(1);
  });

  it('turns the head by pan and tilt (degrees) and the beam by the profile zoom', () => {
    apply([visual(moverFixture.id, { pan: 0.5 + 90 / 540, tilt: 0.5 + 30 / 270, zoom: 1 })]);
    expect(applied(2)).toMatchObject({ panDeg: 90, tiltDeg: 30, beamAngleDeg: 50 });
    apply([visual(moverFixture.id, { pan: 0.5, tilt: 0.5, zoom: 0 })]);
    expect(applied(2)).toMatchObject({ panDeg: 0, tiltDeg: 0, beamAngleDeg: 10 });
    // No zoom attribute in the look: the middle of the profile range.
    apply([visual(moverFixture.id, { pan: 0.5, tilt: 0.5 })]);
    expect(applied(2).beamAngleDeg).toBe(30);
  });

  it('the scene graph points where the maths says (rotation, invert, swap, offset)', () => {
    const odd = makeFixture(moverProfile, 5, {
      position: { x: 1, y: 4, z: 5 },
      rotation: { x: 10, y: -20, z: 65 },
      invertTilt: true,
      swapPanTilt: true,
      panOffsetDeg: 20,
    });
    const viz = toVizFixture(odd, moverProfile);
    rig.scene.setFixtures([viz]);
    const pan = 0.3;
    const tilt = 0.62;
    rig.store.replaceAll([visual(odd.id, { pan, tilt })]);
    settle(rig.clock);
    const anchor = rig.scene.fixtures.beamAnchor(odd.id);
    if (!anchor) throw new Error('no anchor');
    anchor.updateWorldMatrix(true, false);
    // The beam cone's axis is the anchor's local -Y.
    const world = new Vector3(0, -1, 0).transformDirection(anchor.matrixWorld);
    const [vx, vy, vz] = threeToVenue(world.x, world.y, world.z);

    const aim = resolveAim({ panDeg: 0, tiltDeg: 0 }, viz.aim, viz.ranges, pan, tilt);
    const expected = new Float64Array(3);
    beamDirection(expected, viz.matrix, aim.panDeg, aim.tiltDeg);
    expect(vx).toBeCloseTo(expected[0] ?? 0, 4);
    expect(vy).toBeCloseTo(expected[1] ?? 0, 4);
    expect(vz).toBeCloseTo(expected[2] ?? 0, 4);
  });

  it('puts the floor spot where the beam meets the floor', () => {
    apply([
      visual(parFixture.id),
      visual(moverFixture.id, { pan: 0.5 + 90 / 540, tilt: 0.5 + 30 / 270 }),
    ]);
    // A PAR hanging straight down lights the floor right below it.
    const parSpot = rig.scene.fixtures.spotCenter(1);
    expect(parSpot?.[0]).toBeCloseTo(2, 5);
    expect(parSpot?.[2]).toBeCloseTo(-3, 5);
    // The mover at height 6.5 leans 30 degrees toward +x: 6.5 * tan(30) = 3.75 m.
    const moverSpot = rig.scene.fixtures.spotCenter(2);
    expect(moverSpot?.[0]).toBeCloseTo(-4 + 6.5 * Math.tan(Math.PI / 6), 1);
    expect(moverSpot?.[2]).toBeCloseTo(-8, 1);
    // Pointing up or sideways reaches no floor and shows no spot.
    apply([visual(moverFixture.id, { pan: 0.5, tilt: 0.5 + 135 / 270 })]);
    expect(rig.scene.fixtures.spotCenter(2)).toBeNull();
    expect(applied(2).visible).toBe(true);
  });

  it('toggles beams, labels and quality', () => {
    apply([visual(parFixture.id)]);
    expect(applied(1).visible).toBe(true);
    rig.scene.fixtures.setBeams(false);
    expect(applied(1).visible).toBe(false);
    expect(rig.scene.fixtures.spotCenter(1)).toBeNull();
    rig.scene.fixtures.setBeams(true);
    expect(applied(1).visible).toBe(true);

    const anchor = rig.scene.fixtures.beamAnchor(parFixture.id);
    const beamWith = (segments: number) =>
      anchor?.children.find(
        (c) => c instanceof Mesh && (c.geometry as BufferGeometry).index?.count === segments * 3,
      );
    const beam = beamWith(SEGMENTS.high);
    expect(beam).toBeDefined();
    rig.scene.setQuality('low');
    const low = beamWith(SEGMENTS.low);
    expect(low).toBeDefined();
  });

  it('picks the fixture nearest to a screen point', () => {
    rig.scene.camera.updateMatrixWorld();
    const screenOf = (f: VizFixture) => {
      const v = new Vector3(f.position.x, f.position.z, -f.position.y).project(rig.scene.camera);
      return { x: (v.x * 0.5 + 0.5) * 800, y: (-v.y * 0.5 + 0.5) * 600 };
    };
    const a = screenOf(vizPar);
    expect(rig.scene.pick(a.x + 4, a.y - 3)).toBe(parFixture.id);
    const b = screenOf(vizMover);
    expect(rig.scene.pick(b.x, b.y)).toBe(moverFixture.id);
    expect(rig.scene.pick(2, 598)).toBeNull();
  });

  it('marks the selected fixtures', () => {
    rig.scene.fixtures.setSelection([moverFixture.id]);
    expect(applied(2).selected).toBe(true);
    expect(applied(1).selected).toBe(false);
    rig.scene.fixtures.setSelection([]);
    expect(applied(2).selected).toBe(false);
  });
});

describe('fixtures follow the rig', () => {
  it('adds, moves, rebuilds and removes fixtures, keeping the look of those that stay', () => {
    rig = build([vizPar]);
    rig.store.replaceAll([visual(parFixture.id, { intensity: 0.4 })]);
    settle(rig.clock);
    expect(rig.scene.fixtures.count).toBe(1);

    rig.scene.setFixtures([vizPar, vizMover]);
    expect(rig.scene.fixtures.count).toBe(2);

    const moved = toVizFixture({ ...parFixture, position: { x: 5, y: 3, z: 6 } }, par);
    rig.scene.setFixtures([moved]);
    expect(rig.scene.fixtures.count).toBe(1);
    expect(rig.scene.applied()[0]?.intensity).toBeCloseTo(0.4, 2);
    settle(rig.clock);
    expect(rig.scene.fixtures.spotCenter(1)?.[0]).toBeCloseTo(5, 5);

    rig.scene.setFixtures([]);
    expect(rig.scene.fixtures.count).toBe(0);
  });

  it('shows a fallback box for a fixture whose profile is gone', () => {
    const lost = toVizFixture(makeFixture(par, 9, { position: { x: 1, y: 1, z: 4 } }), undefined);
    rig = build([lost]);
    expect(lost.kind).toBe('box');
    expect(rig.scene.fixtures.count).toBe(1);
  });
});

describe('disposal', () => {
  it('releases every GPU resource when a fixture goes away and when the scene is disposed', () => {
    const geometryDispose = vi.spyOn(BufferGeometry.prototype, 'dispose');
    const materialDispose = vi.spyOn(Material.prototype, 'dispose');
    const textureDispose = vi.spyOn(Texture.prototype, 'dispose');
    try {
      rig = build([]);
      const baseline = rig.scene.fixtures.resourceCount;
      const stageBaseline = rig.scene.stage.resourceCount;
      rig.scene.setFixtures([vizPar, vizMover]);
      expect(rig.scene.fixtures.resourceCount).toBeGreaterThan(baseline);
      geometryDispose.mockClear();
      materialDispose.mockClear();
      rig.scene.setFixtures([vizMover]);
      // The PAR's own materials (beam, spot, glow, label, ring) are released.
      expect(materialDispose.mock.calls.length).toBeGreaterThanOrEqual(3);
      rig.scene.setFixtures([]);
      expect(rig.scene.fixtures.resourceCount).toBe(baseline);

      rig.scene.setFixtures([vizPar, vizMover]);
      geometryDispose.mockClear();
      materialDispose.mockClear();
      textureDispose.mockClear();
      rig.scene.dispose();
      expect(rig.renderer.dispose).toHaveBeenCalledTimes(1);
      expect(rig.scene.fixtures.resourceCount).toBe(0);
      expect(rig.scene.stage.resourceCount).toBe(0);
      expect(stageBaseline).toBeGreaterThan(0);
      expect(geometryDispose.mock.calls.length).toBeGreaterThanOrEqual(8);
      expect(materialDispose.mock.calls.length).toBeGreaterThanOrEqual(8);
      // No frame is ever requested after disposal.
      rig.store.replaceAll([visual(parFixture.id)]);
      expect(rig.clock.pending).toBe(0);
      rig.scene.dispose(); // idempotent
      expect(rig.renderer.dispose).toHaveBeenCalledTimes(1);
    } finally {
      geometryDispose.mockRestore();
      materialDispose.mockRestore();
      textureDispose.mockRestore();
    }
  });

  it('rebuilding the stage does not leak', () => {
    rig = build([]);
    const before = rig.scene.stage.resourceCount;
    for (let i = 0; i < 5; i++) {
      rig.scene.setPlan({ widthM: 20 + i, depthM: 12, gridM: 0.5 }, null);
    }
    expect(rig.scene.stage.resourceCount).toBe(before);
  });
});

describe('camera', () => {
  it('follows the preset until the user moves it, and keeps a restored camera', () => {
    rig = build([vizPar], { controls: true });
    settle(rig.clock);
    const initial = rig.scene.getCamera();
    // A narrower view re-frames the default camera (it is still automatic).
    rig.scene.setSize(300, 600, 1);
    expect(rig.scene.getCamera().position[2]).toBeGreaterThan(initial.position[2]);

    rig.scene.setCamera({ position: [1, 2, 3], target: [0, 0, 0] });
    rig.scene.setSize(900, 600, 1);
    const position = rig.scene.getCamera().position;
    [1, 2, 3].forEach((v, i) => expect(position[i]).toBeCloseTo(v, 6));
  });

  it('moves to a preset over a few frames and reports the destination', () => {
    rig = build([vizPar], { controls: true });
    settle(rig.clock);
    const reported = vi.fn();
    rig.scene.onCameraChange(reported);
    rig.scene.setPreset('top');
    expect(rig.clock.pending).toBe(1);
    settle(rig.clock);
    expect(rig.scene.getCamera().position[1]).toBeGreaterThan(10);
    expect(reported).toHaveBeenCalled();
    rig.scene.frameRig();
    settle(rig.clock);
    expect(rig.scene.getCamera().target[0]).toBeCloseTo(2, 3);
  });
});

describe('performance with 200 fixtures', () => {
  it('updates a 30 Hz stream cheaply and draws nothing when idle', () => {
    const profile = moverProfile;
    const list: VizFixture[] = [];
    for (let i = 0; i < 200; i++) {
      list.push(
        toVizFixture(
          makeFixture(profile, i + 1, {
            position: { x: (i % 20) - 10, y: Math.floor(i / 20) + 1, z: 6 },
          }),
          profile,
        ),
      );
    }
    rig = build(list);
    const ids = list.map((f) => f.id);
    const send = (t: number) =>
      rig.store.replaceAll(
        ids.map((id, i) =>
          visual(id, {
            intensity: 0.5 + 0.5 * Math.sin(t + i),
            pan: 0.5 + 0.3 * Math.sin(t * 0.7 + i),
            tilt: 0.5 + 0.2 * Math.cos(t + i),
            zoom: 0.5,
            color: { r: 1, g: 0.5 + 0.5 * Math.sin(t), b: 0 },
          }),
        ),
      );
    settle(rig.clock);
    const frames = 120;
    const started = performance.now();
    for (let f = 0; f < frames; f++) {
      if (f % 2 === 0) send(f / 10); // 30 Hz of state on a 60 Hz frame loop
      rig.clock.tick(1000 / 60);
    }
    const perFrame = (performance.now() - started) / frames;
    // Generous bound (CI machines vary); a real laptop does this in well under 2 ms.
    expect(perFrame).toBeLessThan(12);
    expect(rig.scene.applied()).toHaveLength(200);
    settle(rig.clock);
    const calls = rig.renderer.render.mock.calls.length;
    rig.clock.tick(16);
    expect(rig.renderer.render.mock.calls.length).toBe(calls);
  });
});
