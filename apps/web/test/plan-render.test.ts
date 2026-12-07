import { venuePlanSchema } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { FixtureLookStore } from '../src/lib/plan/look-store.js';
import { FALLBACK_THEME, contrastRatio, drawPlan, parseCssColor } from '../src/lib/plan/render.js';
import type { RenderFixture, Scene } from '../src/lib/plan/render.js';
import { beamOf, beamRanges } from '../src/lib/plan/visual.js';
import type { VisualInput } from '../src/lib/plan/visual.js';

/** A canvas context that records what was drawn instead of rasterizing it. */
class RecordingContext {
  fillStyles: unknown[] = [];
  strokeStyles: unknown[] = [];
  alphas: number[] = [];
  calls = new Map<string, number>();
  globalAlpha = 1;
  lineWidth = 1;
  lineCap = 'butt';
  font = '';
  textAlign = '';
  textBaseline = '';
  lineJoin = '';
  #fill: unknown = '';
  #stroke: unknown = '';
  get fillStyle(): unknown {
    return this.#fill;
  }
  set fillStyle(value: unknown) {
    this.#fill = value;
    this.fillStyles.push(value);
  }
  get strokeStyle(): unknown {
    return this.#stroke;
  }
  set strokeStyle(value: unknown) {
    this.#stroke = value;
    this.strokeStyles.push(value);
  }
  #count(name: string): void {
    this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
  }
  fill = () => {
    this.#count('fill');
    this.alphas.push(this.globalAlpha);
  };
  /** Every stroke with the style and width it was drawn with. */
  strokes: { style: unknown; width: number }[] = [];
  stroke = () => {
    this.#count('stroke');
    this.strokes.push({ style: this.#stroke, width: this.lineWidth });
  };
  arc = () => this.#count('arc');
  roundRect = () => this.#count('roundRect');
  measureText = () => ({ width: 10 });
  clearRect = () => undefined;
  fillRect = () => undefined;
  strokeRect = () => undefined;
  beginPath = () => undefined;
  moveTo = () => undefined;
  lineTo = () => undefined;
  save = () => undefined;
  restore = () => undefined;
  translate = () => undefined;
  rotate = () => undefined;
  setLineDash = () => undefined;
  fillText = () => undefined;
  strokeText = () => undefined;
  drawImage = () => undefined;
}

const profileKinds = {
  par: { kind: 'par', cells: 1, sizeM: 0.3, widthM: 0.3 },
  moving: { kind: 'moving', cells: 1, sizeM: 0.38, widthM: 0.38 },
  bar: { kind: 'bar', cells: 8, sizeM: 1, widthM: 0.12 },
} as const;

function scene(fixtures: RenderFixture[]): Scene {
  return {
    width: 1200,
    height: 800,
    view: { x: 600, y: 700, scale: 40 },
    plan: venuePlanSchema.parse({}),
    fixtures,
    backgroundImage: null,
    lasso: null,
    calibration: [],
    theme: FALLBACK_THEME,
    labels: true,
    captions: { meters: (value) => `${value} m` },
  };
}

function fixtureAt(
  id: string,
  x: number,
  y: number,
  kind: keyof typeof profileKinds = 'par',
): RenderFixture {
  return {
    id,
    x,
    y,
    yaw: 0,
    glyph: profileKinds[kind],
    label: id,
    selected: false,
  };
}

const visual = (id: string, intensity: number, color = { r: 1, g: 0, b: 0 }, extra = {}) =>
  ({
    fixtureId: id,
    intensity,
    color,
    ...extra,
  }) as VisualInput;

describe('drawPlan: fixtures Live is holding', () => {
  const arcs = (fixtures: RenderFixture[]) => {
    const ctx = new RecordingContext();
    drawPlan(ctx as never, scene(fixtures));
    return { arcs: ctx.calls.get('arc') ?? 0, ctx };
  };

  it('adds a dashed ring and an L badge to a held fixture, and only to that one', () => {
    const plain = arcs([fixtureAt('a', 0, 5), fixtureAt('b', 2, 5)]);
    const held = arcs([{ ...fixtureAt('a', 0, 5), liveHeld: true }, fixtureAt('b', 2, 5)]);
    // The ring and the badge circle.
    expect(held.arcs - plain.arcs).toBe(2);
    expect(held.ctx.strokeStyles).toContain(FALLBACK_THEME.warn);
    expect(plain.ctx.strokeStyles).not.toContain(FALLBACK_THEME.warn);
  });
});

describe('drawPlan with fixture looks', () => {
  it('draws a dark fixture as an outline with the neutral body and no tint or halo', () => {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 0)]);
    const ctx = new RecordingContext();
    drawPlan(ctx as never, scene([{ ...fixtureAt('a', 0, 5), ...lookOf(store, 'a') }]));
    expect(ctx.fillStyles).not.toContain('rgb(255, 0, 0)');
    // Body fill and outline are still drawn so the fixture stays visible.
    expect(ctx.fillStyles).toContain(FALLBACK_THEME.fixtureFill);
    expect(ctx.strokeStyles).toContain(FALLBACK_THEME.fixtureStroke);
  });

  it('tints a lit fixture with its color at its intensity, and adds a halo under it', () => {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 0.64)]);
    const ctx = new RecordingContext();
    drawPlan(ctx as never, scene([{ ...fixtureAt('a', 0, 5), ...lookOf(store, 'a') }]));
    expect(ctx.fillStyles.filter((s) => s === 'rgb(255, 0, 0)')).toHaveLength(2);
    // Halo (0.55 * glow) first, then the body tint (sqrt(intensity)).
    const glow = 0.55 * Math.pow(0.64, 1.5);
    expect(ctx.alphas.some((a) => Math.abs(a - glow) < 1e-9)).toBe(true);
    expect(ctx.alphas.some((a) => Math.abs(a - 0.8) < 1e-9)).toBe(true);
  });

  it('draws bars and moving heads (with a beam) without throwing', () => {
    const store = new FixtureLookStore();
    store.replaceAll([
      visual('bar', 1),
      visual('mover', 1, { r: 0, g: 1, b: 0 }, { pan: 0.75, tilt: 0.8 }),
      visual('dark-mover', 0, { r: 0, g: 1, b: 0 }, { pan: 0.25, tilt: 0.2 }),
    ]);
    const fixtures = [
      { ...fixtureAt('bar', -3, 5, 'bar'), ...lookOf(store, 'bar') },
      { ...fixtureAt('mover', 0, 5, 'moving'), ...lookOf(store, 'mover', true) },
      { ...fixtureAt('dark-mover', 3, 5, 'moving'), ...lookOf(store, 'dark-mover', true) },
    ];
    const ctx = new RecordingContext();
    drawPlan(ctx as never, scene(fixtures));
    expect(ctx.calls.get('roundRect')).toBeGreaterThan(0);
    expect(ctx.fillStyles).toContain('rgb(0, 255, 0)');
  });
});

function lookOf(store: FixtureLookStore, id: string, moving = false): Partial<RenderFixture> {
  const look = store.get(id);
  if (!look) return {};
  return {
    look,
    ...(moving ? { beam: beamOf(look, 0, beamRanges(undefined)) } : {}),
  };
}

describe('500 fixtures at 30 Hz', () => {
  const N = 500;
  const ids = Array.from({ length: N }, (_, i) => `fx-${i}`);
  const fixtures = ids.map((id, i) =>
    fixtureAt(
      id,
      -8 + (i % 25) * 0.65,
      1 + Math.floor(i / 25) * 0.6,
      i % 10 === 0 ? 'moving' : 'par',
    ),
  );
  const event = (full: boolean, phase: number) => ({
    programVersion: 1,
    full,
    fixtures: ids.map((id, i) =>
      visual(
        id,
        (Math.sin(phase + i) + 1) / 2,
        { r: 1, g: (i % 7) / 7, b: 0.2 },
        i % 10 === 0 ? { pan: 0.5, tilt: 0.7 } : {},
      ),
    ),
  });

  it('applies a full 500-fixture delta and draws a frame well inside the 33 ms budget', () => {
    const store = new FixtureLookStore();
    store.applyEvent(event(true, 0));
    const ranges = beamRanges(undefined);
    const frame = () => {
      const render = fixtures.map((f) => {
        const look = store.get(f.id);
        return look
          ? { ...f, look, beam: f.glyph.kind === 'moving' ? beamOf(look, f.yaw, ranges) : null }
          : f;
      });
      drawPlan(new RecordingContext() as never, scene(render));
    };
    frame(); // warm up

    const frames = 60;
    const started = performance.now();
    for (let n = 0; n < frames; n++) {
      store.applyEvent(event(false, n));
      frame();
    }
    const perFrame = (performance.now() - started) / frames;
    // Measures the JS cost (event application, look derivation, draw command generation) with
    // a recording context; rasterization is the browser's. The CI bound is deliberately loose.
    console.info(`plan live frame, 500 fixtures: ${perFrame.toFixed(2)} ms (JS only)`);
    expect(perFrame).toBeLessThan(33);
  });

  it('applying a delta for 500 fixtures costs well under a millisecond per fixture', () => {
    const store = new FixtureLookStore();
    store.applyEvent(event(true, 0));
    const delta = event(false, 1);
    const started = performance.now();
    for (let n = 0; n < 100; n++) store.applyEvent(delta);
    const perEvent = (performance.now() - started) / 100;
    console.info(`state:fixtures delta apply, 500 fixtures: ${perEvent.toFixed(3)} ms`);
    expect(perEvent).toBeLessThan(5);
  });
});

describe('pale fixtures on the light theme', () => {
  const light = {
    ...FALLBACK_THEME,
    bg: '#e3e8ec',
    stage: '#ffffff',
    fixtureFill: '#d9e0e6',
    fixtureStroke: '#4a5865',
    fixtureOutline: '#16202a',
  };
  const lightScene = (fixtures: RenderFixture[]): Scene => ({ ...scene(fixtures), theme: light });
  const white = { r: 1, g: 1, b: 1 };

  it('parses CSS colors and measures contrast', () => {
    expect(parseCssColor('rgb(255, 0, 0)')).toEqual([255, 0, 0]);
    expect(parseCssColor('#0f0')).toEqual([0, 255, 0]);
    expect(parseCssColor('#16202a')).toEqual([22, 32, 42]);
    expect(parseCssColor('nonsense')).toBeNull();
    expect(contrastRatio('rgb(255, 255, 255)', '#ffffff')).toBeCloseTo(1, 5);
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
  });

  it('outlines a white fixture, its halo and its beam with the strong outline color', () => {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 1, white), visual('m', 1, white, { pan: 0.75, tilt: 0.8 })]);
    const ctx = new RecordingContext();
    drawPlan(
      ctx as never,
      lightScene([
        { ...fixtureAt('a', -2, 5), ...lookOf(store, 'a') },
        { ...fixtureAt('m', 2, 5, 'moving'), ...lookOf(store, 'm', true) },
      ]),
    );
    expect(ctx.strokeStyles).toContain(light.fixtureOutline);
    // The muted outline alone (the old treatment) is not what the lit bodies use any more.
    expect(
      ctx.strokeStyles.filter((s) => s === light.fixtureOutline).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('leaves a colored fixture with the normal outline', () => {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 1, { r: 0.8, g: 0, b: 0 })]);
    const ctx = new RecordingContext();
    drawPlan(ctx as never, lightScene([{ ...fixtureAt('a', 0, 5), ...lookOf(store, 'a') }]));
    expect(ctx.strokeStyles).not.toContain(light.fixtureOutline);
    expect(ctx.strokeStyles).toContain(light.fixtureStroke);
  });

  it('does not add the outline on the dark theme, where white reads fine', () => {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 1, white)]);
    const ctx = new RecordingContext();
    const dark = { ...scene([{ ...fixtureAt('a', 0, 5), ...lookOf(store, 'a') }]) };
    drawPlan(ctx as never, { ...dark, theme: { ...FALLBACK_THEME, fixtureOutline: '#123456' } });
    expect(ctx.strokeStyles).not.toContain('#123456');
  });
});

describe('fixture outlines are the same for every color', () => {
  // A strong-outline color nothing else in the scene uses, so its strokes can be told apart.
  const dark = { ...FALLBACK_THEME, fixtureOutline: '#abcdef' };
  const light = {
    ...FALLBACK_THEME,
    bg: '#e3e8ec',
    stage: '#ffffff',
    fixtureFill: '#d9e0e6',
    fixtureStroke: '#4a5865',
    fixtureOutline: '#fedcba',
  };
  const colors = {
    white: { r: 1, g: 1, b: 1 },
    blue: { r: 0, g: 0, b: 0.6 },
    red: { r: 0.7, g: 0, b: 0 },
    amber: { r: 1, g: 0.65, b: 0 },
    green: { r: 0, g: 0.8, b: 0.2 },
  };

  /** The strokes a lone lit fixture of `kind` makes, in the given theme. */
  function outlineStrokes(
    theme: typeof dark,
    color: { r: number; g: number; b: number },
    kind: keyof typeof profileKinds = 'par',
    selected = false,
  ) {
    const store = new FixtureLookStore();
    store.replaceAll([visual('a', 1, color, kind === 'moving' ? { pan: 0.75, tilt: 0.8 } : {})]);
    const ctx = new RecordingContext();
    drawPlan(ctx as never, {
      ...scene([
        { ...fixtureAt('a', 0, 5, kind), ...lookOf(store, 'a', kind === 'moving'), selected },
      ]),
      theme,
    });
    return ctx.strokes.filter(
      (s) => s.style === theme.fixtureOutline || s.style === theme.fixtureStroke,
    );
  }

  for (const [name, theme] of [
    ['dark', dark],
    ['light', light],
  ] as const) {
    it(`draws every color with a 1.5 px body outline and no ring on the ${name} stage`, () => {
      for (const [colorName, color] of Object.entries(colors)) {
        const strokes = outlineStrokes(theme, color);
        // Only the body: no ring around the halo, no thicker outline.
        expect(strokes, colorName).toHaveLength(1);
        expect(strokes[0]?.width, colorName).toBe(1.5);
      }
    });

    it(`only the outline color differs between colors on the ${name} stage`, () => {
      const used = new Set(
        Object.values(colors).map((color) => outlineStrokes(theme, color)[0]?.style),
      );
      // Low-contrast colors get the strong outline, the others the normal one, nothing else.
      expect([...used].every((s) => s === theme.fixtureOutline || s === theme.fixtureStroke)).toBe(
        true,
      );
      // At least one color is low-contrast on each stage (dark blue / white), so both appear.
      expect(used.size).toBe(2);
    });

    it(`gives a moving head's beam the same strokes for every color on the ${name} stage`, () => {
      const widths = Object.values(colors).map((color) =>
        outlineStrokes(theme, color, 'moving').map((s) => s.width),
      );
      for (const w of widths) expect(w).toEqual(widths[0]);
    });
  }

  it('selected fixtures are 2.5 px whatever the color', () => {
    for (const color of Object.values(colors)) {
      const store = new FixtureLookStore();
      store.replaceAll([visual('a', 1, color)]);
      const ctx = new RecordingContext();
      drawPlan(ctx as never, {
        ...scene([{ ...fixtureAt('a', 0, 5), ...lookOf(store, 'a'), selected: true }]),
        theme: dark,
      });
      expect(ctx.strokes.some((s) => s.style === dark.accent && s.width === 2.5)).toBe(true);
      // The strong outline color is not used on a selected fixture's body.
      expect(ctx.strokes.some((s) => s.style === dark.fixtureOutline)).toBe(false);
    }
  });
});

describe('rotation handle', () => {
  class TextContext extends RecordingContext {
    texts: string[] = [];
    override fillText = (...args: unknown[]) => {
      this.texts.push(String(args[0]));
      return undefined;
    };
  }

  it('is drawn with its angle only in Edit layout', () => {
    const fixture = { ...fixtureAt('a', 0, 2), selected: true, yaw: -90, label: '' };
    const outside = new TextContext();
    drawPlan(outside as never, scene([fixture]));
    expect(outside.texts).not.toContain('270°');

    const editing = new TextContext();
    drawPlan(editing as never, { ...scene([fixture]), rotationHandle: true });
    expect(editing.texts).toContain('270°');
  });
});
