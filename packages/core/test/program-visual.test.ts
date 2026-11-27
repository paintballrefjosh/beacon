import { describe, expect, it } from 'vitest';
import {
  buildVisualLayout,
  buildVisualLayoutFromContext,
  createProgramContext,
  fixtureVisualAt,
  colorOfAttributeValues,
  fixtureVisualState,
  wheelColorsOfModel,
} from '../src/index.js';
import { ch, fixture, profile, rgbProfile } from './program-helpers.js';

function setup(profiles: ReturnType<typeof profile>[]) {
  const fixtures = profiles.map((p, i) => fixture(i + 1, p));
  const { ctx } = createProgramContext({ fixtures, profiles });
  return { fixtures, ctx, layout: buildVisualLayoutFromContext(ctx) };
}

/** Slot values (all defaults 0) with the named attributes of fixture `n` set. */
function values(
  ctx: ReturnType<typeof setup>['ctx'],
  fixtureId: string,
  set: Record<string, number>,
) {
  const out = new Float32Array(ctx.slots.length);
  for (const [attr, v] of Object.entries(set)) {
    const i = ctx.index.slotByKey(fixtureId, attr);
    if (i < 0) throw new Error(`no slot ${attr}`);
    out[i] = v;
  }
  return out;
}

describe('fixtureVisualState', () => {
  it('reports intensity, color and pan/tilt per fixture', () => {
    const par = profile([
      ch(0, 'Dimmer'),
      ch(1, 'ColorAdd_R'),
      ch(2, 'ColorAdd_G'),
      ch(3, 'ColorAdd_B'),
    ]);
    const head = profile([ch(0, 'Pan'), ch(1, 'Tilt'), ch(2, 'Dimmer')]);
    const { fixtures, ctx, layout } = setup([par, head]);
    const v = values(ctx, fixtures[0]!.id, { Dimmer: 0.5, ColorAdd_R: 1 });
    v[ctx.index.slotByKey(fixtures[1]!.id, 'Pan')] = 0.25;
    v[ctx.index.slotByKey(fixtures[1]!.id, 'Tilt')] = 0.75;
    const visuals = fixtureVisualState(v, layout);
    expect(visuals.map((x) => x.fixtureId)).toEqual(fixtures.map((f) => f.id));
    expect(visuals[0]?.intensity).toBe(0.5);
    expect(visuals[0]?.color.r).toBeCloseTo(1, 6);
    expect(visuals[0]?.color.g).toBe(0);
    expect(visuals[0]).not.toHaveProperty('pan');
    expect(visuals[1]).toMatchObject({ pan: 0.25, tilt: 0.75, intensity: 0 });
  });

  it('colors are not multiplied by intensity and are sRGB encoded', () => {
    const { fixtures, ctx, layout } = setup([
      profile([ch(0, 'Dimmer'), ch(1, 'ColorAdd_R'), ch(2, 'ColorAdd_G'), ch(3, 'ColorAdd_B')]),
    ]);
    const v = values(ctx, fixtures[0]!.id, {
      Dimmer: 0.1,
      ColorAdd_R: 0.5,
      ColorAdd_G: 0.5,
      ColorAdd_B: 0.5,
    });
    const [visual] = fixtureVisualState(v, layout);
    expect(visual?.intensity).toBeCloseTo(0.1);
    // 0.5 linear is about 0.735 in sRGB.
    expect(visual?.color.r).toBeCloseTo(0.735, 2);
    expect(visual?.color.r).toBeCloseTo(visual?.color.g ?? 0, 5);
  });

  it('shows fixtures without color control as white and without intensity as always on', () => {
    const { ctx, layout } = setup([profile([ch(0, 'Zoom')])]);
    const [visual] = fixtureVisualState(new Float32Array(ctx.slots.length), layout);
    expect(visual?.intensity).toBe(1);
    expect(visual?.color.r).toBeCloseTo(1, 6);
    expect(visual?.color.b).toBeCloseTo(1, 6);
  });

  it('uses the brightest cell for multi-cell fixtures and CMY subtracts', () => {
    const cmy = profile([
      ch(0, 'Dimmer'),
      ch(1, 'ColorSub_C'),
      ch(2, 'ColorSub_M'),
      ch(3, 'ColorSub_Y'),
    ]);
    const { fixtures, ctx, layout } = setup([cmy]);
    const v = values(ctx, fixtures[0]!.id, { Dimmer: 1, ColorSub_C: 1 });
    const [visual] = fixtureVisualState(v, layout);
    expect(visual?.color.r).toBeCloseTo(0, 2);
    expect(visual?.color.g).toBeCloseTo(1, 2);
    expect(visual?.color.b).toBeCloseTo(1, 2);
  });

  it('includes virtual dimmers and fixtureVisualAt picks one fixture', () => {
    const { fixtures, ctx, layout } = setup([rgbProfile(), rgbProfile()]);
    // RGB-only fixtures get a virtual dimmer slot each.
    expect(ctx.slots.some((s) => s.universe === 0 && s.intensity)).toBe(true);
    const v = new Float32Array(ctx.slots.length);
    for (const s of ctx.index.intensitySlots(fixtures[1]!.id)) v[s] = 0.4;
    expect(fixtureVisualAt(v, layout, 1)?.intensity).toBeCloseTo(0.4);
    expect(fixtureVisualAt(v, layout, 0)?.intensity).toBe(0);
    expect(fixtureVisualAt(v, layout, 5)).toBeUndefined();
  });

  it('works from slots alone (buildVisualLayout) for an empty program', () => {
    const layout = buildVisualLayout([]);
    expect(fixtureVisualState(new Float32Array(0), layout)).toEqual([]);
  });
});

describe('colorOfAttributeValues', () => {
  it('gives the color fixtureVisualState gives for the same values', () => {
    const par = profile([
      ch(0, 'Dimmer'),
      ch(1, 'ColorAdd_R'),
      ch(2, 'ColorAdd_G'),
      ch(3, 'ColorAdd_A'),
      ch(4, 'ColorSub_C'),
    ]);
    const { fixtures, ctx, layout } = setup([par]);
    const set = { ColorAdd_R: 0.6, ColorAdd_G: 0.3, ColorAdd_A: 0.5 };
    const [visual] = fixtureVisualState(values(ctx, fixtures[0]!.id, set), layout);
    const color = colorOfAttributeValues(set);
    expect(color?.r).toBeCloseTo(visual?.color.r ?? -1, 6);
    expect(color?.g).toBeCloseTo(visual?.color.g ?? -1, 6);
    expect(color?.b).toBeCloseTo(visual?.color.b ?? -1, 6);
  });

  it('subtracts CMY, averages cells and ignores other attributes', () => {
    const cyan = colorOfAttributeValues({ ColorSub_C: 1 });
    expect(cyan?.r).toBe(0);
    expect(cyan?.g).toBeCloseTo(1, 6);
    expect(cyan?.b).toBeCloseTo(1, 6);
    const cells = colorOfAttributeValues({ 'ColorAdd_R.0': 1, 'ColorAdd_B.1': 1 });
    expect(cells?.r).toBeCloseTo(0.735, 2);
    expect(cells?.g).toBe(0);
    expect(colorOfAttributeValues({ Dimmer: 1, Pan: 0.5 })).toBeNull();
    expect(colorOfAttributeValues({})).toBeNull();
  });

  it('shows the slot of a color wheel when given its table', () => {
    const model = {
      cells: [
        {
          emitters: new Set<string>(),
          cmy: new Set<string>(),
          wheel: {
            attribute: 'Color1',
            entries: [
              { value: 0, lab: [100, 0, 0] as const },
              { value: 0.5, lab: [53.2, 80.1, 67.2] as const },
            ],
          },
        },
      ],
    };
    const wheels = wheelColorsOfModel(model);
    expect([...wheels.keys()]).toEqual(['Color1']);
    const red = colorOfAttributeValues({ Color1: 0.52 }, wheels);
    expect(red?.r).toBeCloseTo(1, 1);
    expect(red?.g).toBeLessThan(0.1);
    expect(colorOfAttributeValues({ Color1: 0.52 })).toBeNull();
  });
});
