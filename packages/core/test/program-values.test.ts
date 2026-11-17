import { describe, expect, it } from 'vitest';
import {
  compileSlotValues,
  expandSelection,
  MAX_PRESET_DEPTH,
  resolveAttributeValues,
} from '../src/index.js';
import type { AttributeValues, Diagnostic } from '../src/index.js';
import {
  ch,
  color,
  ctxFor,
  fid,
  fixture,
  group,
  preset,
  presetRef,
  profile,
  raw,
  rgbProfile,
  tid,
} from './program-helpers.js';

function toObject(map: Map<number, number>): Record<number, number> {
  return Object.fromEntries(map);
}

describe('resolveAttributeValues: raw and capability', () => {
  const p = profile([
    ch(0, 'Dimmer'),
    ch(1, 'Gobo1', {
      capabilities: [
        { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
        { id: 'gobo3', name: 'Gobo 3', kind: 'slot', dmxFrom: 30, dmxTo: 39 },
      ],
    }),
    ch(2, 'Shutter1', {
      resolution: 16,
      capabilities: [{ id: 'strobe', name: 'Strobe', kind: 'strobe', dmxFrom: 1000, dmxTo: 2000 }],
    }),
  ]);
  const f = fixture(1, p);
  const ctx = ctxFor([f], [p]);

  it('writes raw values (clamped) to the addressed slots', () => {
    expect(toObject(resolveAttributeValues(f.id, { Dimmer: raw(0.5) }, ctx))).toEqual({ 0: 0.5 });
    expect(toObject(resolveAttributeValues(f.id, { Dimmer: raw(7) }, ctx))).toEqual({ 0: 1 });
  });

  it('skips attributes the fixture does not have, without a diagnostic', () => {
    const diagnostics: Diagnostic[] = [];
    expect(resolveAttributeValues(f.id, { Tilt: raw(1) }, ctx, diagnostics).size).toBe(0);
    expect(diagnostics).toEqual([]);
  });

  it('capability: default midpoint, position within range, 16-bit normalization', () => {
    const mid = resolveAttributeValues(f.id, { Gobo1: { kind: 'capability', id: 'gobo3' } }, ctx);
    expect(mid.get(1)).toBeCloseTo(34.5 / 255);
    const start = resolveAttributeValues(
      f.id,
      { Gobo1: { kind: 'capability', id: 'gobo3', value: 0 } },
      ctx,
    );
    expect(start.get(1)).toBeCloseTo(30 / 255);
    const end = resolveAttributeValues(
      f.id,
      { Gobo1: { kind: 'capability', id: 'gobo3', value: 1 } },
      ctx,
    );
    expect(end.get(1)).toBeCloseTo(39 / 255);
    const strobe = resolveAttributeValues(
      f.id,
      { Shutter1: { kind: 'capability', id: 'strobe', value: 0.5 } },
      ctx,
    );
    expect(strobe.get(2)).toBeCloseTo(1500 / 65535);
  });

  it('capability: unknown id is skipped with a warning', () => {
    const diagnostics: Diagnostic[] = [];
    const out = resolveAttributeValues(
      f.id,
      { Gobo1: { kind: 'capability', id: 'nope' } },
      ctx,
      diagnostics,
    );
    expect(out.size).toBe(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ level: 'warning', ref: { fixtureId: f.id } });
  });

  it('reports an unknown fixture', () => {
    const diagnostics: Diagnostic[] = [];
    expect(resolveAttributeValues(fid(99), { Dimmer: raw(1) }, ctx, diagnostics).size).toBe(0);
    expect(diagnostics[0]?.ref?.fixtureId).toBe(fid(99));
  });
});

describe('resolveAttributeValues: bar cells and colour', () => {
  const bar = profile(
    [
      ch(0, 'Dimmer'),
      ch(1, 'ColorAdd_R', { cell: 0 }),
      ch(2, 'ColorAdd_G', { cell: 0 }),
      ch(3, 'ColorAdd_B', { cell: 0 }),
      ch(4, 'ColorAdd_R', { cell: 1 }),
      ch(5, 'ColorAdd_G', { cell: 1 }),
      ch(6, 'ColorAdd_B', { cell: 1 }),
    ],
    { cells: 2 },
  );
  const f = fixture(1, bar);
  const ctx = ctxFor([f], [bar]);

  it('bare keys hit every cell, .N keys one cell', () => {
    expect(toObject(resolveAttributeValues(f.id, { ColorAdd_R: raw(0.5) }, ctx))).toEqual({
      1: 0.5,
      4: 0.5,
    });
    expect(toObject(resolveAttributeValues(f.id, { 'ColorAdd_R.1': raw(0.5) }, ctx))).toEqual({
      4: 0.5,
    });
  });

  it('a colour intent resolves per cell; Color.N restricts to one cell', () => {
    const all = resolveAttributeValues(f.id, { Color: color(1, 0, 0.5) }, ctx);
    expect(toObject(all)).toEqual({ 1: 1, 2: 0, 3: 0.5, 4: 1, 5: 0, 6: 0.5 });
    const one = resolveAttributeValues(f.id, { 'Color.0': color(1, 0, 0.5) }, ctx);
    expect(toObject(one)).toEqual({ 1: 1, 2: 0, 3: 0.5 });
  });

  it('explicit raw values beat a colour intent regardless of key order', () => {
    const values: AttributeValues = { 'ColorAdd_R.0': raw(0.1), Color: color(1, 1, 1) };
    const out = resolveAttributeValues(f.id, values, ctx);
    expect(out.get(1)).toBeCloseTo(0.1);
    expect(out.get(4)).toBe(1);
  });

  it('colour on a plain-dimmer fixture is ignored', () => {
    const dim = profile([ch(0, 'Dimmer')]);
    const d = fixture(2, dim);
    const c = ctxFor([d], [dim]);
    expect(resolveAttributeValues(d.id, { Color: color(1, 0, 0) }, c).size).toBe(0);
  });

  it('colour on a virtual-dimmer fixture sets emitters only (not the virtual Dimmer)', () => {
    const p = rgbProfile();
    const r = fixture(3, p);
    const c = ctxFor([r], [p]);
    const out = resolveAttributeValues(r.id, { Color: color(1, 0, 0), Dimmer: raw(0.8) }, c);
    expect(toObject(out)).toEqual({ 0: 1, 1: 0, 2: 0, 3: 0.8 });
  });
});

describe('resolveAttributeValues: presets', () => {
  const rgbDim = profile([
    ch(0, 'Dimmer'),
    ch(1, 'ColorAdd_R'),
    ch(2, 'ColorAdd_G'),
    ch(3, 'ColorAdd_B'),
    ch(4, 'Pan'),
  ]);
  const a = fixture(1, rgbDim);
  const b = fixture(2, rgbDim);

  it('byFixture first, then byProfile fallback', () => {
    const red = preset(1, 'Color', {
      byFixture: { [a.id]: { Color: color(1, 0, 0) } },
      byProfile: { [rgbDim.id]: { Color: color(0, 0, 1) } },
    });
    const ctx = ctxFor([a, b], [rgbDim], { presets: [red] });
    const forA = resolveAttributeValues(a.id, { Preset: presetRef(1) }, ctx);
    expect(forA.get(1)).toBe(1);
    expect(forA.get(3)).toBe(0);
    const forB = resolveAttributeValues(b.id, { Preset: presetRef(1) }, ctx);
    // fixture b: slots 5..9; byProfile blue
    expect(forB.get(5 + 1)).toBe(0);
    expect(forB.get(5 + 3)).toBe(1);
  });

  it('applies only the preset category unless All', () => {
    const mixed = {
      byProfile: {
        [rgbDim.id]: { Color: color(1, 0, 0), Pan: raw(0.25), Dimmer: raw(0.5) },
      },
    };
    const ctx = ctxFor([a], [rgbDim], {
      presets: [preset(1, 'Position', mixed), preset(2, 'Color', mixed), preset(3, 'All', mixed)],
    });
    expect(toObject(resolveAttributeValues(a.id, { P: presetRef(1) }, ctx))).toEqual({ 4: 0.25 });
    expect(toObject(resolveAttributeValues(a.id, { P: presetRef(2) }, ctx))).toEqual({
      1: 1,
      2: 0,
      3: 0,
    });
    expect(toObject(resolveAttributeValues(a.id, { P: presetRef(3) }, ctx))).toEqual({
      0: 0.5,
      1: 1,
      2: 0,
      3: 0,
      4: 0.25,
    });
  });

  it('resolves nested preset references and intersects categories', () => {
    const inner = preset(1, 'All', {
      byProfile: { [rgbDim.id]: { Color: color(0, 1, 0), Pan: raw(0.9) } },
    });
    const outer = preset(2, 'Color', { byProfile: { [rgbDim.id]: { Nested: presetRef(1) } } });
    const ctx = ctxFor([a], [rgbDim], { presets: [inner, outer] });
    // Outer is Color-only, so the nested preset's Pan is filtered out.
    expect(toObject(resolveAttributeValues(a.id, { P: presetRef(2) }, ctx))).toEqual({
      1: 0,
      2: 1,
      3: 0,
    });
  });

  it('guards cycles with an error diagnostic', () => {
    const p1 = preset(1, 'All', {
      byProfile: { [rgbDim.id]: { X: presetRef(2), Dimmer: raw(0.4) } },
    });
    const p2 = preset(2, 'All', { byProfile: { [rgbDim.id]: { X: presetRef(1), Pan: raw(0.6) } } });
    const ctx = ctxFor([a], [rgbDim], { presets: [p1, p2] });
    const diagnostics: Diagnostic[] = [];
    const out = resolveAttributeValues(a.id, { P: presetRef(1) }, ctx, diagnostics);
    expect(toObject(out)).toEqual({ 0: 0.4, 4: 0.6 });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ level: 'error', ref: { presetId: p1.id } });
    expect(diagnostics[0]?.message).toContain('cycle');
  });

  it('limits nesting depth', () => {
    const chain = Array.from({ length: MAX_PRESET_DEPTH + 3 }, (_, i) =>
      preset(i + 1, 'All', {
        byProfile: {
          [rgbDim.id]: {
            Next: presetRef(i + 2),
            ...(i === MAX_PRESET_DEPTH + 2 ? { Dimmer: raw(1) } : {}),
          },
        },
      }),
    );
    const ctx = ctxFor([a], [rgbDim], { presets: chain });
    const diagnostics: Diagnostic[] = [];
    const out = resolveAttributeValues(a.id, { P: presetRef(1) }, ctx, diagnostics);
    expect(out.size).toBe(0);
    expect(diagnostics.some((d) => d.message.includes('deeper'))).toBe(true);
  });

  it('skips a missing preset with a warning', () => {
    const ctx = ctxFor([a], [rgbDim]);
    const diagnostics: Diagnostic[] = [];
    const out = resolveAttributeValues(a.id, { P: presetRef(5), Dimmer: raw(1) }, ctx, diagnostics);
    expect(toObject(out)).toEqual({ 0: 1 });
    expect(diagnostics[0]).toMatchObject({
      level: 'warning',
      ref: { presetId: tid('preset', 5), fixtureId: a.id },
    });
  });

  it('silently skips a preset with nothing for this fixture', () => {
    const other = preset(1, 'All', { byFixture: { [fid(77)]: { Dimmer: raw(1) } } });
    const ctx = ctxFor([a], [rgbDim], { presets: [other] });
    const diagnostics: Diagnostic[] = [];
    expect(resolveAttributeValues(a.id, { P: presetRef(1) }, ctx, diagnostics).size).toBe(0);
    expect(diagnostics).toEqual([]);
  });

  it('explicit values beat presets', () => {
    const p = preset(1, 'All', { byProfile: { [rgbDim.id]: { Dimmer: raw(0.2) } } });
    const ctx = ctxFor([a], [rgbDim], { presets: [p] });
    expect(resolveAttributeValues(a.id, { Dimmer: raw(0.9), P: presetRef(1) }, ctx).get(0)).toBe(
      0.9,
    );
  });

  it('a cell-suffixed preset key restricts the preset to that cell', () => {
    const bar = profile([ch(0, 'ColorAdd_R', { cell: 0 }), ch(1, 'ColorAdd_R', { cell: 1 })], {
      cells: 2,
    });
    const f = fixture(1, bar);
    const p = preset(1, 'Color', { byProfile: { [bar.id]: { ColorAdd_R: raw(1) } } });
    const ctx = ctxFor([f], [bar], { presets: [p] });
    expect(toObject(resolveAttributeValues(f.id, { 'Pre.1': presetRef(1) }, ctx))).toEqual({
      1: 1,
    });
  });
});

describe('compileSlotValues', () => {
  it('returns sorted typed arrays across fixtures', () => {
    const p = profile([ch(0, 'Dimmer'), ch(1, 'Pan')]);
    const f1 = fixture(1, p);
    const f2 = fixture(2, p);
    const ctx = ctxFor([f1, f2], [p]);
    const out = compileSlotValues(
      {
        [f2.id]: { Pan: raw(0.5), Dimmer: raw(1) },
        [f1.id]: { Pan: raw(0.25) },
        [fid(50)]: { Dimmer: raw(1) },
      },
      ctx,
    );
    expect([...out.slots]).toEqual([1, 2, 3]);
    expect([...out.values]).toEqual([0.25, 1, 0.5]);
    expect(out.slots).toBeInstanceOf(Int32Array);
    expect(out.values).toBeInstanceOf(Float32Array);
  });
});

describe('expandSelection', () => {
  const g1 = group(1, [fid(1), fid(2), fid(3)]);
  const g2 = group(2, [fid(3), fid(4)]);

  it('expands groups, dedupes and preserves order', () => {
    expect(expandSelection([g2.id, fid(1), g1.id, fid(9)], [g1, g2])).toEqual([
      fid(3),
      fid(4),
      fid(1),
      fid(2),
      fid(9),
    ]);
  });

  it('accepts a Map and can drop unknown fixtures', () => {
    const map = new Map([
      [g1.id, g1],
      [g2.id, g2],
    ]);
    expect(expandSelection([g1.id, fid(8)], map, new Set([fid(1), fid(3), fid(8)]))).toEqual([
      fid(1),
      fid(3),
      fid(8),
    ]);
    expect(expandSelection([], map)).toEqual([]);
  });
});
