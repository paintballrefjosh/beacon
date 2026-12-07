import { describe, expect, it } from 'vitest';
import { buildColorModel, resolveColor, resolveColorChannels } from '../src/index.js';
import type { ChannelDef, ColorIntent, FixtureProfile } from '../src/index.js';
import { ch, profile, wheel } from './program-helpers.js';

function model(channels: ChannelDef[], extra: Partial<FixtureProfile> & { cells?: number } = {}) {
  const p = profile(channels, extra);
  return buildColorModel(p, channels);
}

const rgb = (r: number, g: number, b: number, whiteBoost = false): ColorIntent => ({
  r,
  g,
  b,
  whiteBoost,
});

const RGB = [ch(0, 'ColorAdd_R'), ch(1, 'ColorAdd_G'), ch(2, 'ColorAdd_B')];

describe('resolveColor', () => {
  it('maps straight to RGB', () => {
    expect(resolveColor(rgb(1, 0.5, 0.25), model(RGB))).toEqual({
      ColorAdd_R: 1,
      ColorAdd_G: 0.5,
      ColorAdd_B: 0.25,
    });
  });

  it('clamps out-of-range input', () => {
    expect(resolveColor(rgb(2, -1, 0.5), model(RGB))).toEqual({
      ColorAdd_R: 1,
      ColorAdd_G: 0,
      ColorAdd_B: 0.5,
    });
  });

  it('RGBW: white stays 0 without whiteBoost, extracts min(r,g,b) with it', () => {
    const m = model([...RGB, ch(3, 'ColorAdd_W')]);
    expect(resolveColor(rgb(1, 0.6, 0.4), m)).toEqual({
      ColorAdd_W: 0,
      ColorAdd_R: 1,
      ColorAdd_G: 0.6,
      ColorAdd_B: 0.4,
    });
    const boosted = resolveColor(rgb(1, 0.6, 0.4, true), m);
    expect(boosted['ColorAdd_W']).toBeCloseTo(0.4);
    expect(boosted['ColorAdd_R']).toBeCloseTo(0.6);
    expect(boosted['ColorAdd_G']).toBeCloseTo(0.2);
    expect(boosted['ColorAdd_B']).toBeCloseTo(0);
    expect(resolveColor(rgb(1, 1, 1, true), m)).toEqual({
      ColorAdd_W: 1,
      ColorAdd_R: 0,
      ColorAdd_G: 0,
      ColorAdd_B: 0,
    });
  });

  it('RGB + WW/CW splits white onto both whites', () => {
    const m = model([...RGB, ch(3, 'ColorAdd_WW'), ch(4, 'ColorAdd_CW')]);
    const out = resolveColor(rgb(0.5, 0.5, 0.5, true), m);
    expect(out['ColorAdd_WW']).toBeCloseTo(0.5);
    expect(out['ColorAdd_CW']).toBeCloseTo(0.5);
    expect(out['ColorAdd_R']).toBeCloseTo(0);
  });

  it('RGBA: extracts amber on the orange side', () => {
    const m = model([...RGB, ch(3, 'ColorAdd_A')]);
    const orange = resolveColor(rgb(1, 0.5, 0), m);
    expect(orange['ColorAdd_A']).toBeCloseTo(1);
    expect(orange['ColorAdd_R']).toBeCloseTo(0);
    expect(orange['ColorAdd_G']).toBeCloseTo(0);
    const blue = resolveColor(rgb(0, 0, 1), m);
    expect(blue).toEqual({ ColorAdd_A: 0, ColorAdd_R: 0, ColorAdd_G: 0, ColorAdd_B: 1 });
  });

  it('uses ColorAdd_RY as amber and ColorAdd_GY as lime when there is no A or L', () => {
    const m = model([...RGB, ch(3, 'ColorAdd_GY'), ch(4, 'ColorAdd_RY')]);
    const orange = resolveColor(rgb(1, 0.25, 0), m);
    expect(orange['ColorAdd_RY']).toBeCloseTo(1);
    expect(orange['ColorAdd_R']).toBeCloseTo(0);
    expect(orange['ColorAdd_G']).toBeCloseTo(0);
    expect(orange['ColorAdd_GY']).toBe(0);
    const mint = resolveColor(rgb(0.6, 1, 0), m);
    expect(mint['ColorAdd_GY']).toBeCloseTo(1);
    expect(mint['ColorAdd_R']).toBeCloseTo(0);
    expect(mint['ColorAdd_RY']).toBe(0);
    const a = model([...RGB, ch(3, 'ColorAdd_A'), ch(4, 'ColorAdd_RY')]);
    expect(resolveColor(rgb(1, 0.5, 0), a)).toMatchObject({ ColorAdd_A: 1 });
    expect(resolveColor(rgb(1, 0.5, 0), a)['ColorAdd_RY']).toBeUndefined();
  });

  it('RGBAL+UV: lime on the green side, UV always 0, residuals never negative', () => {
    const m = model([
      ...RGB,
      ch(3, 'ColorAdd_A'),
      ch(4, 'ColorAdd_L'),
      ch(5, 'ColorAdd_UV'),
      ch(6, 'ColorAdd_W'),
    ]);
    const out = resolveColor(rgb(0.2, 1, 0), m);
    expect(out['ColorAdd_L']).toBeCloseTo(0.4);
    expect(out['ColorAdd_UV']).toBe(0);
    expect(out['ColorAdd_G']).toBeCloseTo(0.6);
    for (const v of Object.values(out)) expect(v).toBeGreaterThanOrEqual(-1e-9);
    for (const intent of [rgb(1, 1, 0, true), rgb(0.3, 0.9, 0.7, true), rgb(1, 0.2, 0.9, true)]) {
      for (const v of Object.values(resolveColor(intent, m))) {
        expect(v).toBeGreaterThanOrEqual(-1e-9);
        expect(v).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });

  it('CMY inverts RGB and ignores whiteBoost', () => {
    const m = model([ch(0, 'ColorSub_C'), ch(1, 'ColorSub_M'), ch(2, 'ColorSub_Y')]);
    expect(resolveColor(rgb(1, 0, 0.25, true), m)).toEqual({
      ColorSub_C: 0,
      ColorSub_M: 1,
      ColorSub_Y: 0.75,
    });
  });

  it('color wheel picks the nearest slot and its range midpoint', () => {
    const m = model(
      [
        ch(0, 'Color1', {
          capabilities: [
            {
              id: 'o',
              name: 'Open',
              kind: 'open',
              dmxFrom: 0,
              dmxTo: 9,
              wheelId: 'w',
              slotIndex: 0,
            },
            { id: 'r', name: 'Red', dmxFrom: 10, dmxTo: 19, wheelId: 'w', slotIndex: 1 },
            { id: 'b', name: 'Blue', dmxFrom: 20, dmxTo: 29, wheelId: 'w', slotIndex: 2 },
            { id: 'g', name: 'Green', dmxFrom: 30, dmxTo: 39, wheelId: 'w', slotIndex: 3 },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', [undefined, '#ff0000', '#0000ff', '#00ff00'])] },
    );
    expect(resolveColor(rgb(1, 0.05, 0), m)).toEqual({ Color1: 14.5 / 255 });
    expect(resolveColor(rgb(0, 0.1, 1), m)).toEqual({ Color1: 24.5 / 255 });
    expect(resolveColor(rgb(0.1, 1, 0.1), m)).toEqual({ Color1: 34.5 / 255 });
    // The open slot has no color and is treated as white.
    expect(resolveColor(rgb(1, 1, 1), m)).toEqual({ Color1: 4.5 / 255 });
  });

  it('16-bit color wheel normalizes by 65535', () => {
    const m = model(
      [
        ch(0, 'Color1', {
          resolution: 16,
          capabilities: [
            { id: 'r', name: 'Red', dmxFrom: 0, dmxTo: 65535, wheelId: 'w', slotIndex: 0 },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', ['#ff0000'])] },
    );
    expect(resolveColor(rgb(1, 0, 0), m)['Color1']).toBeCloseTo(0.5, 4);
  });

  it('ignores fixtures with no color (plain dimmer, white-only, uncolored wheel)', () => {
    expect(resolveColor(rgb(1, 0, 0), model([ch(0, 'Dimmer')]))).toEqual({});
    expect(resolveColor(rgb(1, 0, 0), model([ch(0, 'Dimmer'), ch(1, 'ColorAdd_W')]))).toEqual({});
    const noColors = model(
      [ch(0, 'Color1', { capabilities: [{ id: 'a', name: 'A', dmxFrom: 0, dmxTo: 9 }] })],
      {},
    );
    expect(noColors.cells).toHaveLength(0);
  });

  it('prefers emitters over CMY and wheel', () => {
    const m = model([...RGB, ch(3, 'ColorSub_C'), ch(4, 'Color1')]);
    expect(Object.keys(resolveColor(rgb(1, 0, 0), m)).sort()).toEqual([
      'ColorAdd_B',
      'ColorAdd_G',
      'ColorAdd_R',
    ]);
  });

  it('is cell-aware: each cell gets keyed values, onlyCell restricts', () => {
    const m = model(
      [
        ch(0, 'ColorAdd_R', { cell: 0 }),
        ch(1, 'ColorAdd_G', { cell: 0 }),
        ch(2, 'ColorAdd_B', { cell: 0 }),
        ch(3, 'ColorAdd_R', { cell: 1 }),
        ch(4, 'ColorAdd_G', { cell: 1 }),
        ch(5, 'ColorAdd_B', { cell: 1 }),
        ch(6, 'ColorAdd_W', { cell: 1 }),
      ],
      { cells: 2 },
    );
    const all = resolveColor(rgb(1, 1, 1, true), m);
    expect(all).toMatchObject({
      'ColorAdd_R.0': 1,
      'ColorAdd_G.0': 1,
      'ColorAdd_B.0': 1,
      'ColorAdd_W.1': 1,
      'ColorAdd_R.1': 0,
    });
    expect(Object.keys(all)).toHaveLength(3 + 4);
    expect(Object.keys(resolveColor(rgb(1, 0, 0), m, 1)).every((k) => k.endsWith('.1'))).toBe(true);
    expect(resolveColor(rgb(1, 0, 0), m, 5)).toEqual({});
  });
});

describe('resolveColorChannels', () => {
  it('writes 0 to the emitters the color does not use', () => {
    const m = model([...RGB, ch(3, 'ColorAdd_GY'), ch(4, 'ColorAdd_RY'), ch(5, 'ColorAdd_CTO')]);
    expect(resolveColorChannels(rgb(0, 0, 1), m)).toEqual({
      ColorAdd_R: 0,
      ColorAdd_G: 0,
      ColorAdd_B: 1,
      ColorAdd_GY: 0,
      ColorAdd_RY: 0,
      ColorAdd_CTO: 0,
    });
  });

  it('gives nothing for a fixture without color', () => {
    expect(resolveColorChannels(rgb(1, 0, 0), model([ch(0, 'Dimmer')]))).toEqual({});
  });
});
