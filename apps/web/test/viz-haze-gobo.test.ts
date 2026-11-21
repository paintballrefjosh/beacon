/* eslint-disable @typescript-eslint/unbound-method -- asserting on vi.spyOn'ed dispose methods */
import type { FixtureId } from '@beacon/core';
import { Mesh, ShaderMaterial, Texture } from 'three';
import type { Object3D } from 'three';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ManualFrameClock } from '../src/lib/frame-clock.js';
import { FixtureLookStore } from '../src/lib/plan/look-store.js';
import type { VisualInput } from '../src/lib/plan/visual.js';
import { goboKeyOf, goboPatternOf } from '../src/lib/viz/gobo.js';
import { toVizFixture } from '../src/lib/viz/fixture-model.js';
import type { VizFixture } from '../src/lib/viz/fixture-model.js';
import { GoboTextureCache, maskPixels } from '../src/lib/viz/three/gobo-textures.js';
import type { GoboLoader } from '../src/lib/viz/three/gobo-textures.js';
import { VisualizerScene } from '../src/lib/viz/three/visualizer-scene.js';
import type { RendererLike } from '../src/lib/viz/three/visualizer-scene.js';
import { makeFixture, makeProfile } from './rig-fixtures.js';

// jsdom has no 2D canvas: label and glow textures are skipped, as in a browser without one.
beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

// ---- gobo texture cache ---------------------------------------------------------------------

/** A loader whose textures resolve when the test says so. */
function controlledLoader() {
  const textures: Texture[] = [];
  const pending: { key: string; resolve: () => void; reject: () => void }[] = [];
  const loader: GoboLoader = (key) =>
    new Promise<Texture>((resolve, reject) => {
      const texture = new Texture();
      vi.spyOn(texture, 'dispose');
      textures.push(texture);
      pending.push({ key, resolve: () => resolve(texture), reject: () => reject(new Error('x')) });
    });
  const flush = async () => {
    for (const p of pending.splice(0)) p.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };
  return { loader, textures, pending, flush };
}

describe('GoboTextureCache', () => {
  it('loads a key once however many users, and disposes when the last lets go', async () => {
    const c = controlledLoader();
    const changed = vi.fn();
    const cache = new GoboTextureCache(c.loader, changed);
    cache.acquire('a.png');
    cache.acquire('a.png');
    expect(c.pending).toHaveLength(1);
    expect(cache.texture('a.png')).toBeNull();
    await c.flush();
    expect(changed).toHaveBeenCalledTimes(1);
    const texture = c.textures[0] as Texture;
    expect(cache.texture('a.png')).toBe(texture);
    expect(cache.loadedKeys()).toEqual(['a.png']);
    cache.release('a.png');
    expect(texture.dispose).not.toHaveBeenCalled();
    cache.release('a.png');
    expect(texture.dispose).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(0);
    expect(cache.texture('a.png')).toBeNull();
    // A new user loads it again.
    cache.acquire('a.png');
    expect(c.pending).toHaveLength(1);
    cache.dispose();
  });

  it('discards a load that arrives after the last user left, and survives a failure', async () => {
    const c = controlledLoader();
    const changed = vi.fn();
    const cache = new GoboTextureCache(c.loader, changed);
    cache.acquire('late.png');
    cache.release('late.png');
    await c.flush();
    expect(c.textures[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    expect(cache.size).toBe(0);

    cache.acquire('bad.png');
    c.pending.at(-1)?.reject();
    await Promise.resolve();
    await Promise.resolve();
    expect(cache.texture('bad.png')).toBeNull();
    cache.release('bad.png');
    expect(cache.size).toBe(0);
  });

  it('disposes everything it holds', async () => {
    const c = controlledLoader();
    const cache = new GoboTextureCache(c.loader);
    cache.acquire('x');
    cache.acquire('y');
    await c.flush();
    cache.dispose();
    expect(
      c.textures.every((t) => (t.dispose as ReturnType<typeof vi.fn>).mock.calls.length === 1),
    ).toBe(true);
    expect(cache.size).toBe(0);
  });
});

describe('gobo masks and slot lookup', () => {
  it('masks by alpha when the picture is transparent, else by brightness (inverting a white sheet)', () => {
    // Opaque black shape on transparent: alpha is the mask.
    const alpha = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 0]);
    maskPixels(alpha);
    expect([...alpha]).toEqual([255, 255, 255, 255, 255, 255, 255, 0]);
    // Opaque white shape on black: brightness is the mask.
    const bright = new Uint8ClampedArray([
      255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255,
    ]);
    maskPixels(bright);
    expect([bright[3], bright[7]]).toEqual([255, 0]);
    // Opaque black shape on a white sheet: inverted so the shape lets the light through.
    const sheet = new Uint8ClampedArray([
      255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255,
    ]);
    maskPixels(sheet);
    expect([sheet[3], sheet[15]]).toEqual([0, 255]);
  });

  it('picks a built-in pattern by slot name and keys a picture by its resource URL', () => {
    expect(goboPatternOf('Leaf breakup')).toBe('breakup');
    expect(goboPatternOf('Dots 3')).toBe('dots');
    expect(goboPatternOf('Stripes')).toBe('lines');
    expect(goboPatternOf('Open')).toBeNull();
    expect(goboPatternOf('Gobo 4')).toBeNull();

    const fixture = {
      profileId: 'prof',
      wheels: new Map([
        [
          'g',
          [
            { name: 'Open' },
            { name: 'Star', image: 'wheels/star.png' },
            { name: 'Dots' },
            { name: 'Gobo 4' },
          ],
        ],
      ]),
    };
    const url = (profileId: string, name: string) => `/p/${profileId}/${name}`;
    expect(goboKeyOf(fixture, null, url)).toBeNull();
    expect(goboKeyOf(fixture, { wheelId: 'g', slotIndex: 1 }, url)).toBe('/p/prof/wheels/star.png');
    expect(goboKeyOf(fixture, { wheelId: 'g', slotIndex: 2 }, url)).toBe('proc:dots');
    expect(goboKeyOf(fixture, { wheelId: 'g', slotIndex: 3 }, url)).toBeNull();
    expect(goboKeyOf(fixture, { wheelId: 'x', slotIndex: 0 }, url)).toBeNull();
    expect(goboKeyOf(fixture, { wheelId: 'g', slotIndex: 9 }, url)).toBeNull();
  });
});

// ---- scene ----------------------------------------------------------------------------------

function fakeRenderer() {
  const canvas = document.createElement('canvas');
  canvas.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 }) as DOMRect;
  return {
    domElement: canvas,
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    setClearColor: vi.fn(),
    render: vi.fn(),
    dispose: vi.fn(),
  } satisfies RendererLike;
}

const profileWithGobos = {
  ...makeProfile(['Dimmer', 'ColorAdd_R']),
  physical: { beamAngleDeg: [20, 20] as [number, number] },
  wheels: [
    {
      id: 'g',
      name: 'Gobos',
      kind: 'gobo' as const,
      slots: [{ name: 'Open' }, { name: 'Star', image: 'wheels/star.png' }, { name: 'Dots' }],
    },
  ],
};
const colorWheelProfile = {
  ...makeProfile(['Dimmer']),
  wheels: [{ id: 'c', name: 'Colors', kind: 'color' as const, slots: [{ name: 'Red' }] }],
};
const fixtureA = makeFixture(profileWithGobos, 1, { position: { x: 0, y: 3, z: 6 } });
const vizA = toVizFixture(fixtureA, profileWithGobos);

const visual = (fixtureId: FixtureId, over: Partial<VisualInput> = {}): VisualInput => ({
  fixtureId,
  intensity: 1,
  color: { r: 1, g: 0, b: 0 },
  ...over,
});

interface Rig {
  scene: VisualizerScene;
  renderer: ReturnType<typeof fakeRenderer>;
  clock: ManualFrameClock;
  store: FixtureLookStore;
  loads: string[];
  textures: Texture[];
}

let rig: Rig | undefined;

function build(fixtures: VizFixture[]): Rig {
  const renderer = fakeRenderer();
  const clock = new ManualFrameClock();
  const loads: string[] = [];
  const textures: Texture[] = [];
  const scene = new VisualizerScene({
    renderer,
    clock,
    controls: false,
    loadGobo: (key) => {
      loads.push(key);
      const texture = new Texture();
      vi.spyOn(texture, 'dispose');
      textures.push(texture);
      return Promise.resolve(texture);
    },
  });
  const store = new FixtureLookStore();
  scene.setSize(800, 600, 2);
  scene.setPlan({ widthM: 20, depthM: 12, gridM: 0.5 }, null);
  scene.fixtures.setGoboUrl((profileId, name) => `/profiles/${profileId}/resources/${name}`);
  scene.setFixtures(fixtures);
  scene.bindStore(store);
  rig = { scene, renderer, clock, store, loads, textures };
  return rig;
}

afterEach(() => {
  rig?.scene.dispose();
  rig = undefined;
});

function settle(clock: ManualFrameClock, max = 100): void {
  for (let i = 0; i < max && clock.pending > 0; i++) clock.tick(16);
}

const flushPromises = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

/** The shader materials of the scene with their uniforms: beams (they have a haze noise) and spots. */
function lightMaterials(root: Object3D, kind: 'beam' | 'spot'): ShaderMaterial[] {
  const found = new Set<ShaderMaterial>();
  root.traverse((object) => {
    const material = object instanceof Mesh ? (object.material as unknown) : null;
    if (!(material instanceof ShaderMaterial)) return;
    const isBeam = material.fragmentShader.includes('vnoise');
    if ((kind === 'beam') === isBeam) found.add(material);
  });
  return [...found];
}

const applied = (n: number) => {
  const found = rig?.scene.applied().find((f) => f.number === n);
  if (!found) throw new Error(`no fixture ${n}`);
  return found;
};

describe('haze', () => {
  it('writes one shared strength to every beam and spot material', () => {
    const { scene, store } = build([
      vizA,
      toVizFixture(makeFixture(profileWithGobos, 2), profileWithGobos),
    ]);
    store.replaceAll([visual(fixtureA.id)]);
    const beams = lightMaterials(scene.scene, 'beam');
    const spots = lightMaterials(scene.scene, 'spot');
    expect(beams).toHaveLength(2);
    expect(spots).toHaveLength(2);
    for (const m of [...beams, ...spots]) expect(m.uniforms['uHaze']?.value).toBe(0);
    scene.setHaze(0.6);
    for (const m of [...beams, ...spots]) expect(m.uniforms['uHaze']?.value).toBe(0.6);
    // The very same uniform object: one write per frame serves every fixture.
    expect(beams[0]?.uniforms['uHaze']).toBe(beams[1]?.uniforms['uHaze']);
    expect(beams[0]?.uniforms['uTime']).toBe(spots[0]?.uniforms['uTime']);
    expect(scene.fixtures.haze).toBe(0.6);
    scene.setHaze(-1);
    expect(scene.fixtures.haze).toBe(0);
    scene.setHaze(7);
    expect(scene.fixtures.haze).toBe(1);
  });

  it('the clock uniform follows the frame time; low quality turns the noise off', () => {
    const { scene, clock, store } = build([vizA]);
    store.replaceAll([visual(fixtureA.id)]);
    scene.setHaze(0.5);
    const beam = lightMaterials(scene.scene, 'beam')[0] as ShaderMaterial;
    clock.tick(500);
    const t0 = beam.uniforms['uTime']?.value as number;
    clock.tick(500);
    expect(beam.uniforms['uTime']?.value as number).toBeGreaterThan(t0);
    expect(beam.uniforms['uNoise']?.value).toBe(1);
    scene.setQuality('low');
    expect(beam.uniforms['uNoise']?.value).toBe(0);
    scene.setQuality('high');
    expect(beam.uniforms['uNoise']?.value).toBe(1);
  });

  it('drifts at about 20 frames a second while lit in haze and is idle in clear air', () => {
    const { scene, clock, store, renderer } = build([vizA]);
    store.replaceAll([visual(fixtureA.id)]);
    settle(clock);
    expect(clock.pending).toBe(0);
    scene.setHaze(0.5);
    clock.tick(16);
    // Haze keeps the loop alive, but draws on a slower beat than the display's.
    const calls = renderer.render.mock.calls.length;
    for (let i = 0; i < 40; i++) clock.tick(16);
    const drawn = renderer.render.mock.calls.length - calls;
    expect(drawn).toBeGreaterThan(8);
    expect(drawn).toBeLessThanOrEqual(15);
    expect(clock.pending).toBe(1);
    scene.setHaze(0);
    settle(clock);
    expect(clock.pending).toBe(0);
    // A dark fixture has nothing to drift.
    scene.setHaze(0.5);
    store.replaceAll([visual(fixtureA.id, { intensity: 0 })]);
    settle(clock);
    expect(clock.pending).toBe(0);
  });
});

describe('gobo projection', () => {
  it('loads the slot picture once, applies it with its rotation, and releases it with the look', async () => {
    const { scene, clock, store, loads, textures } = build([vizA]);
    store.replaceAll([
      visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1, rotationDeg: 45 } }),
    ]);
    expect(loads).toEqual([`/profiles/${profileWithGobos.id}/resources/wheels/star.png`]);
    expect(applied(1)).toMatchObject({ gobo: loads[0], goboLoaded: false });
    await flushPromises();
    settle(clock);
    expect(applied(1)).toMatchObject({ goboLoaded: true, goboRotationDeg: 45 });
    const spot = lightMaterials(scene.scene, 'spot')[0] as ShaderMaterial;
    const beam = lightMaterials(scene.scene, 'beam')[0] as ShaderMaterial;
    for (const m of [spot, beam]) {
      expect(m.uniforms['uHasGobo']?.value).toBe(1);
      expect(m.uniforms['uGobo']?.value).toBe(textures[0]);
      expect(m.uniforms['uGoboRot']?.value).toBeCloseTo(Math.PI / 4);
    }
    // The same look again loads nothing; another slot (a built-in pattern) loads its own.
    store.replaceAll([
      visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1, rotationDeg: 90 } }),
    ]);
    expect(loads).toHaveLength(1);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 2 } })]);
    expect(loads).toEqual([expect.stringContaining('star.png'), 'proc:dots']);
    // Letting go of the star disposes its texture; the open beam lets go of the pattern.
    expect(textures[0]?.dispose).toHaveBeenCalledTimes(1);
    await flushPromises();
    store.replaceAll([visual(fixtureA.id)]);
    settle(clock);
    expect(applied(1).gobo).toBeNull();
    expect(textures[1]?.dispose).toHaveBeenCalledTimes(1);
    expect(spot.uniforms['uHasGobo']?.value).toBe(0);
    expect(scene.fixtures.goboTextures.size).toBe(0);
  });

  it('a spinning gobo keeps the loop going at the ambient rate', async () => {
    const { clock, store } = build([vizA]);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1, spinHz: 0.5 } })]);
    await flushPromises();
    settle(clock);
    expect(clock.pending).toBe(1);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1 } })]);
    settle(clock);
    expect(clock.pending).toBe(0);
  });

  it('keeps the texture across a fixture rebuild and frees it when the fixture goes', async () => {
    const { scene, clock, store, loads, textures } = build([vizA]);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1 } })]);
    await flushPromises();
    settle(clock);
    // Moving the fixture rebuilds its node: same texture, no reload, nothing disposed.
    scene.setFixtures([{ ...vizA, position: { ...vizA.position, x: 3 } }]);
    expect(loads).toHaveLength(1);
    expect(textures[0]?.dispose).not.toHaveBeenCalled();
    expect(applied(1).gobo).toBe(loads[0]);
    scene.setFixtures([]);
    expect(textures[0]?.dispose).toHaveBeenCalledTimes(1);
    expect(scene.fixtures.goboTextures.size).toBe(0);
  });

  it('ignores a gobo for a slot the profile does not have and for colour wheels', () => {
    const colored = toVizFixture(makeFixture(colorWheelProfile, 5), colorWheelProfile);
    expect(colored.wheels.size).toBe(0);
    const { store, loads } = build([vizA]);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'nope', slotIndex: 0 } })]);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 0 } })]);
    expect(loads).toHaveLength(0);
    expect(applied(1).gobo).toBeNull();
  });

  it('releases the textures of a disposed scene', async () => {
    const { scene, store, textures } = build([vizA]);
    store.replaceAll([visual(fixtureA.id, { gobo: { wheelId: 'g', slotIndex: 1 } })]);
    await flushPromises();
    scene.dispose();
    expect(textures[0]?.dispose).toHaveBeenCalled();
  });
});

describe('prism and iris', () => {
  it('a prism draws three beams with three spots; without it two of them hide', () => {
    const { scene, store, clock } = build([vizA]);
    store.replaceAll([visual(fixtureA.id)]);
    settle(clock);
    const beams = () => {
      let n = 0;
      scene.scene.traverse((o) => {
        if (
          o instanceof Mesh &&
          o.material instanceof ShaderMaterial &&
          o.material.fragmentShader.includes('vnoise') &&
          o.visible
        )
          n++;
      });
      return n;
    };
    const spots = () => {
      let n = 0;
      scene.scene.traverse((o) => {
        if (
          o instanceof Mesh &&
          o.material instanceof ShaderMaterial &&
          !o.material.fragmentShader.includes('vnoise') &&
          o.visible
        )
          n++;
      });
      return n;
    };
    expect([beams(), spots()]).toEqual([1, 1]);
    store.replaceAll([visual(fixtureA.id, { prism: true })]);
    settle(clock);
    expect(applied(1).prism).toBe(true);
    expect([beams(), spots()]).toEqual([3, 3]);
    // Outer spots are symmetric about the centre one (a par pointing straight down).
    const centre = scene.fixtures.spotCenter(1) as [number, number, number];
    const xs: number[] = [];
    scene.scene.traverse((o) => {
      if (
        o instanceof Mesh &&
        o.material instanceof ShaderMaterial &&
        o.visible &&
        !o.material.fragmentShader.includes('vnoise')
      ) {
        xs.push(o.position.x - centre[0]);
      }
    });
    const outer = xs.filter((x) => Math.abs(x) > 0.1).sort((a, b) => a - b);
    expect(outer).toHaveLength(2);
    expect((outer[0] as number) + (outer[1] as number)).toBeCloseTo(0, 3);
    expect(Math.abs(outer[0] as number)).toBeGreaterThan(1);
    store.replaceAll([visual(fixtureA.id)]);
    settle(clock);
    expect([beams(), spots()]).toEqual([1, 1]);
  });

  it('the iris narrows the drawn beam angle and the floor spot', () => {
    const { scene, store, clock } = build([vizA]);
    store.replaceAll([visual(fixtureA.id)]);
    settle(clock);
    expect(applied(1).beamAngleDeg).toBe(20);
    const wide = scene.fixtures.spotCenter(1);
    expect(wide).not.toBeNull();
    store.replaceAll([visual(fixtureA.id, { iris: 1 })]);
    settle(clock);
    expect(applied(1)).toMatchObject({ iris: 1, beamAngleDeg: 3 });
  });
});
