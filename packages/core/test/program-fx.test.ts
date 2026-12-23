import { describe, expect, it } from 'vitest';
import {
  applyEffect,
  bakePhases,
  compileEffect,
  compileEffects,
  compilePresetEffects,
  compileProgram,
  expandPresetEffects,
  deserializeProgramEffect,
  resolveCuelist,
  resolveCueState,
  serializeProgramEffect,
} from '../src/index.js';
import type {
  Diagnostic,
  EffectId,
  EffectInstance,
  Fixture,
  SerializedProgramEffect,
  FixtureProfile,
  GroupId,
} from '../src/index.js';
import {
  ch,
  compileInput,
  ctxFor,
  cue,
  cuelist,
  fid,
  fixture,
  group,
  preset,
  presetRef,
  profile,
  raw,
  rgbProfile,
  tid,
  wheel,
} from './program-helpers.js';

const eid = (n: number) => tid<EffectId>('effect', n);

function fx(n: number, extra: Partial<EffectInstance> = {}): EffectInstance {
  return {
    id: eid(n),
    name: `Fx ${n}`,
    targets: { fixtureIds: [fid(1)] },
    kind: 'waveform',
    attributes: ['Dimmer'],
    waveform: 'sine',
    rate: { mode: 'hz', hz: 1 },
    size: 1,
    offset: 0,
    mode: 'relative',
    phase: { start: 0, spreadDeg: 0 },
    grouping: { blocks: 1, wings: 1, direction: 'forward' },
    ...extra,
  };
}

function grouping(extra: Partial<EffectInstance['grouping']>): EffectInstance['grouping'] {
  return { blocks: 1, wings: 1, direction: 'forward', ...extra };
}

const dimmer = profile([ch(0, 'Dimmer')]);
const mover = profile([ch(0, 'Dimmer'), ch(1, 'Pan'), ch(2, 'Tilt')]);

function dimmers(n: number, extra: (i: number) => Partial<Fixture> = () => ({})): Fixture[] {
  return Array.from({ length: n }, (_, i) =>
    fixture(i + 1, dimmer, { patch: { universe: 1, address: i + 1 }, ...extra(i) }),
  );
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => fid(i + 1));

function phasesOf(effect: EffectInstance, fixtures: Fixture[], p: FixtureProfile = dimmer) {
  const ctx = ctxFor(fixtures, [p]);
  const out = compileEffect(effect, ctx);
  return out ? [...out.phases] : null;
}

describe('compileEffect: targets and attributes', () => {
  it('expands a group then fixtureIds, de-duplicated in order', () => {
    const fs = dimmers(5);
    const g = group(1, [fid(3), fid(1)]);
    const ctx = ctxFor(fs, [dimmer], { groups: [g] });
    const out = compileEffect(
      fx(1, { targets: { groupId: g.id, fixtureIds: [fid(1), fid(5), fid(3)] } }),
      ctx,
    )!;
    const keys = [...out.slots].map((s) => ctx.slots[s]!.fixtureId);
    expect(keys).toEqual([fid(3), fid(1), fid(5)]);
  });

  it('expands a group of groups in resolved (depth first) order, which phase follows', () => {
    const fs = dimmers(5);
    const inner = group(2, [fid(5), fid(2)]);
    const parent = group(1, [fid(4)], [inner.id]);
    const ctx = ctxFor(fs, [dimmer], { groups: [parent, inner] });
    const out = compileEffect(fx(1, { targets: { groupId: parent.id } }), ctx)!;
    const keys = [...out.slots].map((s) => ctx.slots[s]!.fixtureId);
    expect(keys).toEqual([fid(4), fid(5), fid(2)]);
    // Phase spreads along that order: the first fixture leads, the last trails.
    const spread = compileEffect(
      fx(1, { targets: { groupId: parent.id }, phase: { start: 0, spreadDeg: 180 } }),
      ctx,
    )!;
    const phases = [...spread.phases];
    expect(phases[0]).toBeLessThan(phases[1]!);
    expect(phases[1]).toBeLessThan(phases[2]!);
  });

  it('reports unknown groups and fixtures and drops them', () => {
    const ctx = ctxFor(dimmers(1), [dimmer]);
    const d: Diagnostic[] = [];
    const out = compileEffect(
      fx(1, {
        targets: { groupId: tid<GroupId>('group', 9), fixtureIds: [fid(1), fid(77)] },
      }),
      ctx,
      d,
    )!;
    expect(out.slots).toHaveLength(1);
    expect(d.map((x) => x.message)).toEqual([
      expect.stringContaining('unknown group'),
      expect.stringContaining(`unknown fixture ${fid(77)}`),
    ]);
  });

  it('returns null with a diagnostic when nothing is driven', () => {
    const ctx = ctxFor(dimmers(1), [dimmer]);
    const d: Diagnostic[] = [];
    expect(compileEffect(fx(1, { targets: { fixtureIds: [fid(50)] } }), ctx, d)).toBeNull();
    expect(d.some((x) => x.message.includes('drives no slots'))).toBe(true);
  });

  it('matches explicit names (bare = every cell, Name.N = one cell)', () => {
    const cells = profile(
      [ch(0, 'Dimmer', { cell: 0 }), ch(1, 'Dimmer', { cell: 1 }), ch(2, 'Dimmer', { cell: 2 })],
      { cells: 3 },
    );
    const ctx = ctxFor([fixture(1, cells)], [cells]);
    const all = compileEffect(fx(1, { attributes: ['Dimmer'] }), ctx)!;
    expect([...all.slots].map((s) => ctx.slots[s]!.attribute)).toEqual([
      'Dimmer.0',
      'Dimmer.1',
      'Dimmer.2',
    ]);
    const one = compileEffect(fx(1, { attributes: ['Dimmer.1'] }), ctx)!;
    expect([...one.slots].map((s) => ctx.slots[s]!.attribute)).toEqual(['Dimmer.1']);
  });

  it('a category matches all slots of that category, skipping snap slots', () => {
    const p = profile(
      [
        ch(0, 'Dimmer'),
        ch(1, 'ColorAdd_R'),
        ch(2, 'Color1', {
          capabilities: [
            { id: 'a', name: 'A', dmxFrom: 0, dmxTo: 255, wheelId: 'w', slotIndex: 0 },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', ['#ff0000'])] },
    );
    const ctx = ctxFor([fixture(1, p)], [p]);
    const out = compileEffect(fx(1, { attributes: 'Color' }), ctx)!;
    expect([...out.slots].map((s) => ctx.slots[s]!.attribute)).toEqual(['ColorAdd_R']);
  });

  it('Intensity drives the virtual dimmer of a fixture without a real one', () => {
    const rgb = rgbProfile();
    const ctx = ctxFor([fixture(1, rgb)], [rgb]);
    const byCategory = compileEffect(fx(1, { attributes: 'Intensity' }), ctx)!;
    const byName = compileEffect(fx(1, { attributes: ['Dimmer'] }), ctx)!;
    for (const out of [byCategory, byName]) {
      expect(out.slots).toHaveLength(1);
      const slot = ctx.slots[out.slots[0]!]!;
      expect(slot).toMatchObject({ attribute: 'Dimmer', universe: 0, intensity: true });
    }
  });

  it('skips fixtures without the attributes with one warning per effect', () => {
    const fs = [
      fixture(1, dimmer),
      fixture(2, mover, { patch: { universe: 1, address: 10 } }),
      fixture(3, dimmer, { patch: { universe: 1, address: 20 } }),
    ];
    const ctx = ctxFor(fs, [dimmer, mover]);
    const d: Diagnostic[] = [];
    const out = compileEffect(
      fx(1, { attributes: ['Pan'], targets: { fixtureIds: ids(3) } }),
      ctx,
      d,
    )!;
    expect(out.slots).toHaveLength(1);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ level: 'warning' });
    expect(d[0]!.message).toContain('2 of 3');
    const none = compileEffect(fx(1, { attributes: ['Gobo1'] }), ctx, d);
    expect(none).toBeNull();
  });

  it('passes parameters through with defaults', () => {
    const ctx = ctxFor(dimmers(1), [dimmer]);
    const a = compileEffect(
      fx(1, {
        waveform: 'sawUp',
        rate: { mode: 'tempo', multiplier: 2 },
        size: 0.5,
        offset: 0.25,
        mode: 'absolute',
        duty: 0.3,
        fadeInSec: 1,
        fadeOutSec: 2,
      }),
      ctx,
    )!;
    expect(a).toMatchObject({
      id: eid(1),
      kind: 'waveform',
      waveform: 3,
      rate: { mode: 'tempo', multiplier: 2 },
      size: 0.5,
      offset: 0.25,
      mode: 'absolute',
      duty: 0.3,
      fadeInSec: 1,
      fadeOutSec: 2,
      steps: 0,
      stepFade: 0,
    });
    expect(a.stepValues).toHaveLength(0);
    expect([...a.roles]).toEqual([0]);
    const b = compileEffect(fx(1, { waveform: 'step' }), ctx)!;
    expect(b).toMatchObject({ waveform: 7, duty: 0.5, fadeInSec: 0, fadeOutSec: 0 });
  });
});

describe('compileEffect: position-shape', () => {
  it('drives pan/tilt with roles 1/2 and the shape index', () => {
    const fs = [
      fixture(1, mover),
      fixture(2, mover, { patch: { universe: 1, address: 10 } }),
      fixture(3, dimmer, { patch: { universe: 1, address: 20 } }),
    ];
    const ctx = ctxFor(fs, [mover, dimmer]);
    const d: Diagnostic[] = [];
    const out = compileEffect(
      fx(1, {
        kind: 'position-shape',
        shape: 'figure8',
        attributes: ['Pan', 'Tilt'],
        targets: { fixtureIds: ids(3) },
        size: 0.3,
        offset: 0.1,
        phase: { start: 0, spreadDeg: 180 },
      }),
      ctx,
      d,
    )!;
    expect(out.kind).toBe('shape');
    expect(out.shape).toBe(1);
    expect(out.size).toBe(0.3);
    expect([...out.slots].map((s) => ctx.slots[s]!.attribute)).toEqual([
      'Pan',
      'Tilt',
      'Pan',
      'Tilt',
    ]);
    expect([...out.roles]).toEqual([1, 2, 1, 2]);
    // The pan/tilt pair of one fixture shares its phase; two fixtures spread 0 and 90 degrees.
    expect([...out.phases]).toEqual([0, 0, 0.25, 0.25]);
    expect(d).toHaveLength(1); // the dimmer-only fixture is skipped once
  });

  it('covers every cell of a multi-cell mover', () => {
    const p = profile(
      [
        ch(0, 'Pan', { cell: 0 }),
        ch(1, 'Tilt', { cell: 0 }),
        ch(2, 'Pan', { cell: 1 }),
        ch(3, 'Tilt', { cell: 1 }),
      ],
      { cells: 2 },
    );
    const ctx = ctxFor([fixture(1, p)], [p]);
    const out = compileEffect(fx(1, { kind: 'position-shape', shape: 'circle' }), ctx)!;
    expect([...out.slots].map((s) => ctx.slots[s]!.attribute)).toEqual([
      'Pan.0',
      'Pan.1',
      'Tilt.0',
      'Tilt.1',
    ]);
    expect([...out.roles]).toEqual([1, 1, 2, 2]);
  });
});

describe('bakePhases', () => {
  const p = (spreadDeg: number, start = 0) => ({ start, spreadDeg });

  it('spreads n fixtures evenly across one cycle at 360 degrees', () => {
    expect(bakePhases(4, p(360), grouping({}))).toEqual([0, 0.25, 0.5, 0.75]);
  });

  it('start offsets everything and wraps', () => {
    expect(bakePhases(4, p(360, 90), grouping({}))).toEqual([0.25, 0.5, 0.75, 0]);
    expect(bakePhases(2, p(0, 180), grouping({}))).toEqual([0.5, 0.5]);
  });

  it('spread smaller than 360 compresses the pattern', () => {
    expect(bakePhases(4, p(180), grouping({}))).toEqual([0, 0.125, 0.25, 0.375]);
  });

  it('blocks: consecutive fixtures share a phase', () => {
    // 6 fixtures, blocks of 2 -> 3 blocks
    const r = bakePhases(6, p(360), grouping({ blocks: 2 }));
    expect(r[0]).toBe(0);
    expect(r[1]).toBe(0);
    expect(r[2]).toBeCloseTo(1 / 3, 6);
    expect(r[3]).toBeCloseTo(1 / 3, 6);
    expect(r[4]).toBeCloseTo(2 / 3, 6);
    expect(r[5]).toBeCloseTo(2 / 3, 6);
    // a partial last block
    expect(bakePhases(5, p(360), grouping({ blocks: 2 }))).toEqual(
      [0, 0, 1 / 3, 1 / 3, 2 / 3].map(Math.fround),
    );
  });

  it('wings mirror the order', () => {
    // 8 fixtures, 2 wings: 0 1 2 3 3 2 1 0 over L = 4
    expect(bakePhases(8, p(360), grouping({ wings: 2 }))).toEqual(
      [0, 1, 2, 3, 3, 2, 1, 0].map((j) => Math.fround(j / 4)),
    );
    // 3 wings of 2: 0 1 | 1 0 | 0 1
    expect(bakePhases(6, p(360), grouping({ wings: 3 }))).toEqual(
      [0, 1, 1, 0, 0, 1].map((j) => j / 2),
    );
    // more wings than fixtures degrade to one fixture per wing
    expect(bakePhases(3, p(360), grouping({ wings: 10 }))).toEqual([0, 0, 0]);
  });

  it('direction reverse', () => {
    expect(bakePhases(4, p(360), grouping({ direction: 'reverse' }))).toEqual([0.75, 0.5, 0.25, 0]);
  });

  it('direction bounce: ends first, peak in the middle', () => {
    // nb = 5: min(k, 4-k) = 0 1 2 1 0, scaled by (4/5)/2 = 0.4 per step
    const r = bakePhases(5, p(360), grouping({ direction: 'bounce' }));
    [0, 0.4, 0.8, 0.4, 0].forEach((v, i) => expect(r[i]).toBeCloseTo(v, 6));
    // nb = 4: 0 1 1 0 with peak floor(3/2)=1, scale 3/4
    const r4 = bakePhases(4, p(360), grouping({ direction: 'bounce' }));
    [0, 0.75, 0.75, 0].forEach((v, i) => expect(r4[i]).toBeCloseTo(v, 6));
    // fewer than 3 blocks cannot bounce
    expect(bakePhases(2, p(360), grouping({ direction: 'bounce' }))).toEqual([0, 0]);
  });

  it('direction center-out: centre first, ends last', () => {
    const r = bakePhases(5, p(360), grouping({ direction: 'center-out' }));
    [0.8, 0.4, 0, 0.4, 0.8].forEach((v, i) => expect(r[i]).toBeCloseTo(v, 6));
    const r4 = bakePhases(4, p(360), grouping({ direction: 'center-out' }));
    [0.75, 0.25, 0.25, 0.75].forEach((v, i) => expect(r4[i]).toBeCloseTo(v, 6));
    expect(bakePhases(1, p(360), grouping({ direction: 'center-out' }))).toEqual([0]);
  });

  it('combines wings, blocks and direction', () => {
    // 8 fixtures, 2 wings (L=4), blocks of 2 -> nb=2 per wing, reverse
    // j = 0 1 2 3 3 2 1 0 -> k = 0 0 1 1 1 1 0 0 -> u = (nb-1-k)/nb = .5 .5 0 0 0 0 .5 .5
    expect(bakePhases(8, p(360), grouping({ wings: 2, blocks: 2, direction: 'reverse' }))).toEqual([
      0.5, 0.5, 0, 0, 0, 0, 0.5, 0.5,
    ]);
  });

  it('is empty for no fixtures', () => {
    expect(bakePhases(0, p(360), grouping({}))).toEqual([]);
  });

  it('is baked per fixture in target order by compileEffect', () => {
    const out = phasesOf(
      fx(1, {
        targets: { fixtureIds: [fid(3), fid(1), fid(2)] },
        phase: { start: 0, spreadDeg: 360 },
      }),
      dimmers(3),
    )!;
    // fixture 3 is first in target order
    expect(out[0]).toBe(0);
    expect(out[1]).toBeCloseTo(1 / 3, 6);
    expect(out[2]).toBeCloseTo(2 / 3, 6);
  });

  it('numbers fixtures that are actually driven', () => {
    const fs = [
      fixture(1, mover),
      fixture(2, dimmer, { patch: { universe: 1, address: 10 } }),
      fixture(3, mover, { patch: { universe: 1, address: 20 } }),
    ];
    const ctx = ctxFor(fs, [dimmer, mover]);
    const out = compileEffect(
      fx(1, {
        targets: { fixtureIds: ids(3) },
        attributes: ['Pan'],
        phase: { start: 0, spreadDeg: 360 },
      }),
      ctx,
    )!;
    expect([...out.phases]).toEqual([0, 0.5]);
  });
});

describe('compileEffect: spatial', () => {
  const spatial = (
    axis: 'x' | 'y' | 'radial',
    widthM: number,
    extra: Partial<EffectInstance> = {},
  ) =>
    fx(1, {
      kind: 'spatial',
      targets: { fixtureIds: ids(3) },
      spatial: { axis, widthM },
      // spread is ignored for spatial effects
      phase: { start: 0, spreadDeg: 360 },
      ...extra,
    });
  const fs = [
    fixture(1, dimmer, { position: { x: 0, y: 0, z: 3 } }),
    fixture(2, dimmer, { patch: { universe: 1, address: 2 }, position: { x: 2, y: 3, z: 3 } }),
    fixture(3, dimmer, { patch: { universe: 1, address: 3 }, position: { x: 3, y: -4, z: 3 } }),
  ];

  it('x axis: phase = x / width', () => {
    const r = phasesOf(spatial('x', 4), fs)!;
    expect(r).toEqual([0, 0.5, 0.75]);
  });

  it('y axis wraps negative positions', () => {
    const r = phasesOf(spatial('y', 8), fs)!;
    expect(r).toEqual([0, 3 / 8, 0.5].map(Math.fround));
  });

  it('radial uses distance from the origin', () => {
    const r = phasesOf(spatial('radial', 10), fs)!;
    expect(r[0]).toBe(0);
    expect(r[1]).toBeCloseTo(Math.hypot(2, 3) / 10, 6);
    expect(r[2]).toBeCloseTo(0.5, 6);
  });

  it('adds phase.start and honours reverse direction', () => {
    const r = phasesOf(spatial('x', 4, { phase: { start: 90, spreadDeg: 0 } }), fs)!;
    expect(r).toEqual([0.25, 0.75, 0]);
    const rev = phasesOf(spatial('x', 4, { grouping: grouping({ direction: 'reverse' }) }), fs)!;
    expect(rev).toEqual([0, 0.5, 0.25]);
  });

  it('emits a waveform effect (default sine)', () => {
    const ctx = ctxFor(fs, [dimmer]);
    const out = compileEffect(spatial('x', 4), ctx)!;
    expect(out.kind).toBe('waveform');
    expect(out.waveform).toBe(0);
    const tri = compileEffect(spatial('x', 4, { waveform: 'triangle' }), ctx)!;
    expect(tri.waveform).toBe(1);
  });
});

describe('compileEffect: color-chase', () => {
  const red = { r: 1, g: 0, b: 0, whiteBoost: false };
  const green = { r: 0, g: 1, b: 0, whiteBoost: false };
  const white = { r: 1, g: 1, b: 1, whiteBoost: true };
  const chase = (extra: Partial<EffectInstance> = {}) =>
    fx(1, {
      kind: 'color-chase',
      attributes: 'Color',
      colors: [red, green, white],
      targets: { fixtureIds: ids(2) },
      ...extra,
    });

  it('RGB: one entry per color slot, step values per color', () => {
    const rgb = rgbProfile();
    const fs = [fixture(1, rgb), fixture(2, rgb, { patch: { universe: 1, address: 10 } })];
    const ctx = ctxFor(fs, [rgb]);
    const out = compileEffect(chase({ phase: { start: 0, spreadDeg: 180 } }), ctx)!;
    expect(out.kind).toBe('chase');
    expect(out.mode).toBe('absolute');
    expect(out.steps).toBe(3);
    expect(out.slots).toHaveLength(6);
    expect([...out.slots].map((s) => ctx.slots[s]!.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
    ]);
    // entry-major: R: red,green,white  G: ...  B: ...
    expect([...out.stepValues.slice(0, 9)]).toEqual([1, 0, 1, 0, 1, 1, 0, 0, 1]);
    expect([...out.phases]).toEqual([0, 0, 0, 0.25, 0.25, 0.25]);
    expect(out.stepFade).toBe(0);
  });

  it('RGBW: white boost moves white onto the W emitter', () => {
    const rgbw = profile([
      ch(0, 'ColorAdd_R'),
      ch(1, 'ColorAdd_G'),
      ch(2, 'ColorAdd_B'),
      ch(3, 'ColorAdd_W'),
    ]);
    const ctx = ctxFor([fixture(1, rgbw)], [rgbw]);
    const out = compileEffect(chase({ targets: { fixtureIds: [fid(1)] } }), ctx)!;
    const row = (attr: string) => {
      const entry = [...out.slots].findIndex((s) => ctx.slots[s]!.attribute === attr);
      return [...out.stepValues.slice(entry * 3, entry * 3 + 3)];
    };
    expect(row('ColorAdd_R')).toEqual([1, 0, 0]);
    expect(row('ColorAdd_G')).toEqual([0, 1, 0]);
    expect(row('ColorAdd_B')).toEqual([0, 0, 0]);
    expect(row('ColorAdd_W')).toEqual([0, 0, 1]);
  });

  it('color wheel: the nearest slot per step', () => {
    const wheelProfile = profile(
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
            { id: 'g', name: 'Green', dmxFrom: 30, dmxTo: 39, wheelId: 'w', slotIndex: 2 },
          ],
        }),
      ],
      { wheels: [wheel('w', 'color', [undefined, '#ff0000', '#00ff00'])] },
    );
    const ctx = ctxFor([fixture(1, wheelProfile)], [wheelProfile]);
    const out = compileEffect(chase({ targets: { fixtureIds: [fid(1)] } }), ctx)!;
    expect(out.slots).toHaveLength(1);
    expect(ctx.slots[out.slots[0]!]!.attribute).toBe('Color1');
    const expected = [14.5, 34.5, 4.5].map((v) => Math.fround(v / 255));
    expect([...out.stepValues]).toEqual(expected);
  });

  it('skips fixtures without color control; duty is the lit fraction, solid by default', () => {
    const rgb = rgbProfile();
    const fs = [fixture(1, rgb), fixture(2, dimmer, { patch: { universe: 1, address: 9 } })];
    const ctx = ctxFor(fs, [rgb, dimmer]);
    const d: Diagnostic[] = [];
    const out = compileEffect(chase({ duty: 0.75 }), ctx, d)!;
    expect(out.slots).toHaveLength(3);
    expect(out.stepFade).toBe(0);
    expect(out.duty).toBe(0.75);
    expect(d.filter((x) => x.message.includes('1 of 2'))).toHaveLength(1);
    const solid = compileEffect(chase({}), ctx, [])!;
    expect(solid.duty).toBe(1);
    expect(solid.stepFade).toBe(0);
  });
});

describe('compileEffects', () => {
  it('compiles a list and drops effects that drive nothing', () => {
    const ctx = ctxFor(dimmers(2), [dimmer]);
    const d: Diagnostic[] = [];
    const out = compileEffects(
      [
        fx(1),
        fx(2, { targets: { fixtureIds: [fid(99)] } }),
        fx(3, { targets: { fixtureIds: [fid(2)] } }),
      ],
      ctx,
      d,
    );
    expect(out.map((e) => e.id)).toEqual([eid(1), eid(3)]);
    expect(d.length).toBeGreaterThan(0);
  });
});

describe('cue effects: tracking and sources', () => {
  const a = fx(1);
  const b = fx(2, { targets: { fixtureIds: [fid(2)] } });
  const a2 = fx(1, { size: 0.5 });
  const c = fx(3, { targets: { fixtureIds: [fid(3)] } });

  it('blocked cues contain exactly their own effects; tracking cues add/override by id', () => {
    const list = cuelist([
      cue(1, {}, { effects: [a, b] }),
      cue(2, {}, { mode: 'tracking', effects: [a2, c] }),
      cue(3, {}, { mode: 'tracking' }),
      cue(4, {}, { mode: 'blocked', effects: [c] }),
      cue(5, {}, { mode: 'blocked' }),
    ]);
    const r = resolveCuelist(list);
    const id = (i: number) => r.cues[i]!.effects.map((e) => [e.effect.id, e.effect.size, e.source]);
    const tracked = (n: number) => ({ kind: 'tracked', cueId: cue(n).id, cueNumber: String(n) });
    const rec = { kind: 'recorded' };
    expect(id(0)).toEqual([
      [eid(1), 1, rec],
      [eid(2), 1, rec],
    ]);
    // a is overridden in place (recorded in cue 2), b tracks from cue 1, c is new
    expect(id(1)).toEqual([
      [eid(1), 0.5, rec],
      [eid(2), 1, tracked(1)],
      [eid(3), 1, rec],
    ]);
    // cue 3 tracks with nothing new: sources become "tracked from the cue that recorded them"
    expect(id(2)).toEqual([
      [eid(1), 0.5, tracked(2)],
      [eid(2), 1, tracked(1)],
      [eid(3), 1, tracked(2)],
    ]);
    expect(id(3)).toEqual([[eid(3), 1, rec]]);
    expect(id(4)).toEqual([]);
  });

  it('compileProgram emits effects per cue and shares unchanged compiled effects', () => {
    const fs = dimmers(3);
    const list = cuelist([
      cue(1, {}, { effects: [a, b] }),
      cue(2, {}, { mode: 'tracking', effects: [a2] }),
      cue(3, {}, { mode: 'blocked', effects: [c] }),
    ]);
    const { program, diagnostics } = compileProgram(
      compileInput({ fixtures: fs, profiles: [dimmer], cuelists: [list] }),
    );
    expect(diagnostics).toEqual([]);
    const cues = program.cuelists[0]!.cues;
    expect(cues[0]!.effects.map((e) => e.id)).toEqual([eid(1), eid(2)]);
    expect(cues[1]!.effects.map((e) => [e.id, e.size])).toEqual([
      [eid(1), 0.5],
      [eid(2), 1],
    ]);
    expect(cues[1]!.effects[1]).toBe(cues[0]!.effects[1]); // tracked unchanged: same object
    expect(cues[2]!.effects.map((e) => e.id)).toEqual([eid(3)]);
    expect([...cues[0]!.effects[1]!.slots]).toEqual([1]);
  });

  it('reports effect diagnostics with the cue reference', () => {
    const list = cuelist([
      cue(1, {}, { effects: [fx(1, { targets: { fixtureIds: [fid(40)] } })] }),
    ]);
    const { program, diagnostics } = compileProgram(
      compileInput({ fixtures: dimmers(1), profiles: [dimmer], cuelists: [list] }),
    );
    expect(program.cuelists[0]!.cues[0]!.effects).toEqual([]);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]!.ref).toMatchObject({ cuelistId: list.id, cueId: list.cues[0]!.id });
  });
});

describe('cue.stopEffects', () => {
  const a = fx(1);
  const b = fx(2, { targets: { fixtureIds: [fid(2)] } });
  const ids = (list: ReturnType<typeof cuelist>) =>
    resolveCuelist(list).cues.map((c) => c.effects.map((e) => [e.effect.id, e.source.kind]));

  it('a tracking cue stops inherited effects; it can restart one by recording it again', () => {
    const list = cuelist([
      cue(1, {}, { effects: [a, b] }),
      cue(2, {}, { mode: 'tracking', stopEffects: [eid(1)] }),
      cue(3, {}, { mode: 'tracking' }),
      cue(4, {}, { mode: 'tracking', effects: [a], stopEffects: [eid(2), eid(99)] }),
    ]);
    expect(ids(list)).toEqual([
      [
        [eid(1), 'recorded'],
        [eid(2), 'recorded'],
      ],
      [[eid(2), 'tracked']],
      [[eid(2), 'tracked']],
      // stopping runs before the cue's own effects are added; unknown ids are ignored
      [[eid(1), 'recorded']],
    ]);
  });

  it('a blocked cue ignores stopEffects (it holds only its own effects anyway)', () => {
    const list = cuelist([
      cue(1, {}, { effects: [a] }),
      cue(2, {}, { mode: 'blocked', effects: [b], stopEffects: [eid(2)] }),
    ]);
    expect(ids(list)).toEqual([[[eid(1), 'recorded']], [[eid(2), 'recorded']]]);
  });

  it('applies to the resolved state and the compiled program', () => {
    const list = cuelist([
      cue(1, {}, { effects: [a, b] }),
      cue(2, {}, { mode: 'tracking', stopEffects: [eid(1)] }),
    ]);
    const ctx = ctxFor(dimmers(3), [dimmer]);
    const state = resolveCueState(list, list.cues[1]!.id, ctx)!;
    expect(state.effects.map((e) => e.effect.id)).toEqual([eid(2)]);
    expect(state.programEffects.map((e) => e.id)).toEqual([eid(2)]);
    const { program } = compileProgram(
      compileInput({ fixtures: dimmers(3), profiles: [dimmer], cuelists: [list] }),
    );
    expect(program.cuelists[0]!.cues.map((c) => c.effects.map((e) => e.id))).toEqual([
      [eid(1), eid(2)],
      [eid(2)],
    ]);
  });
});

describe('Overlap: the fixtures take turns', () => {
  /** The dimmers of `n` fixtures with an effect at `cycles` of its rate, over the value `base`. */
  function levels(effect: EffectInstance, n: number, at: number, base = 0.8): number[] {
    const ctx = ctxFor(dimmers(n), [dimmer]);
    const out = compileEffect({ ...effect, targets: { fixtureIds: ids(n) } }, ctx)!;
    // `at` counts cycles as the user set them; the compiled rate counts passes.
    const rate = out.rate.mode === 'hz' ? out.rate.hz : out.rate.multiplier;
    const under = new Float32Array(ctx.slots.length).fill(base);
    const values = new Float32Array(under);
    applyEffect(out, at * rate, 1, under, values);
    return [...out.slots].map((s) => Math.round(values[s]! * 1000) / 1000);
  }
  const wave = (amount: number, per: 'cycle' | 'fixture' = 'cycle', extra = {}) =>
    fx(1, { mode: 'absolute', overlap: { amount, per }, ...extra });

  it('0%: one fixture at a time, each a whole wave; the others wait at the low end', () => {
    // Four turns in a cycle: in the middle of turn k fixture k is at its peak, the others at 0.
    for (let k = 0; k < 4; k++) {
      const want = [0, 0, 0, 0];
      want[k] = 1;
      expect(levels(wave(0), 4, (k + 0.5) / 4)).toEqual(want);
    }
    // Never two at once.
    for (let i = 0; i < 200; i++) {
      expect(levels(wave(0), 4, i / 200).filter((v) => v > 0.001).length).toBeLessThan(2);
    }
  });

  it('100%: all together, the same at both speeds', () => {
    for (const at of [0, 0.25, 0.5, 0.8]) {
      const plain = levels(fx(1, { mode: 'absolute' }), 4, at);
      expect(levels(wave(1), 4, at)).toEqual(plain);
      expect(levels(wave(1, 'fixture'), 4, at)).toEqual(plain);
    }
  });

  it('50%: the next fixture starts halfway through the one before', () => {
    // 3 fixtures: a pass is 1 + 2 x 0.5 = 2 turns. At 0.75 turns the first is at 3/4, the second at 1/4.
    expect(levels(wave(0.5, 'cycle', { waveform: 'sawUp' }), 3, 0.75 / 2)).toEqual([0.75, 0.25, 0]);
  });

  it('per fixture: one cycle of the rate is one turn, so the pass gets longer', () => {
    expect(levels(wave(0, 'fixture'), 4, 0.5)).toEqual([1, 0, 0, 0]);
    expect(levels(wave(0, 'fixture'), 4, 2.5)).toEqual([0, 0, 1, 0]);
    const ctx = ctxFor(dimmers(4), [dimmer]);
    const rateOf = (effect: EffectInstance) =>
      compileEffect({ ...effect, targets: { fixtureIds: ids(4) } }, ctx)!.rate;
    expect(rateOf(wave(0, 'cycle'))).toEqual({ mode: 'hz', hz: 1 });
    expect(rateOf(wave(0, 'fixture'))).toEqual({ mode: 'hz', hz: 0.25 });
    expect(rateOf(wave(0, 'fixture', { rate: { mode: 'tempo', multiplier: 2 } }))).toEqual({
      mode: 'tempo',
      multiplier: 0.5,
    });
  });

  it('the low end of a swing follows size, offset and mode', () => {
    // Absolute 20% to 70%: waits at 20%.
    expect(levels(wave(0, 'cycle', { size: 0.5, offset: 0.2 }), 2, 0.25)).toEqual([0.7, 0.2]);
    // Relative, 80% +- 20%: waits at 60%.
    expect(levels(wave(0, 'cycle', { size: 0.4, mode: 'relative' }), 2, 0.25)).toEqual([1, 0.6]);
  });

  it('everything but intensity waits at its normal value', () => {
    const ctx = ctxFor(
      [fixture(1, mover), fixture(2, mover, { patch: { universe: 1, address: 20 } })],
      [mover],
    );
    const under = new Float32Array(ctx.slots.length).fill(0.3);
    const at = (effect: EffectInstance) => {
      const out = compileEffect({ ...effect, targets: { fixtureIds: ids(2) } }, ctx)!;
      const values = new Float32Array(under);
      applyEffect(out, 0.25, 1, under, values);
      return [...out.slots].map((s) => values[s]!);
    };
    const pan = at(wave(0, 'cycle', { attributes: ['Pan'] }));
    expect(pan[0]).toBeCloseTo(1, 5);
    expect(pan[1]).toBeCloseTo(0.3, 6);
    const circle = at(
      wave(0, 'cycle', { kind: 'position-shape', shape: 'circle', attributes: 'Position' }),
    );
    // Fixture 1 is halfway round (pan at its other end); fixture 2 holds still.
    expect(circle[0]).toBeCloseTo(0, 5);
    expect(circle[2]).toBeCloseTo(0.3, 6);
    expect(circle[3]).toBeCloseTo(0.3, 6);
  });

  it('pan and tilt ease into and out of a turn; the middle of it is the full movement', () => {
    const ctx = ctxFor(
      [fixture(1, mover), fixture(2, mover, { patch: { universe: 1, address: 20 } })],
      [mover],
    );
    const under = new Float32Array(ctx.slots.length).fill(0.3);
    const compiled = (amount: number) =>
      compileEffect(
        {
          ...wave(amount, 'cycle', {
            kind: 'position-shape',
            shape: 'circle',
            attributes: 'Position',
          }),
          targets: { fixtureIds: ids(2) },
        },
        ctx,
      )!;
    const paths = (amount: number) => {
      const out = compiled(amount);
      return Array.from({ length: 401 }, (_, i) => {
        const values = new Float32Array(under);
        applyEffect(out, i / 400, 1, under, values);
        return [...out.slots].map((s) => values[s]!);
      });
    };
    const path = paths(0);
    // No jump anywhere: 1/400 of the cycle is 1/200 of a turn. (A plain start would jump by 0.7.)
    for (let i = 1; i < path.length; i++) {
      path[i]!.forEach((v, k) => expect(Math.abs(v - path[i - 1]![k]!)).toBeLessThan(0.03));
    }
    // Only one moves at a time, and the turn's middle half is the plain circle.
    for (const [pan1, tilt1, pan2, tilt2] of path) {
      const still = (a: number, b: number) => Math.abs(a - 0.3) + Math.abs(b - 0.3) < 1e-6;
      expect(still(pan1!, tilt1!) || still(pan2!, tilt2!)).toBe(true);
    }
    expect(path[60]![0]).toBeCloseTo(0.5 + 0.5 * Math.cos(2 * Math.PI * 0.3), 4);
    // All together: the plain circle from the start.
    expect(paths(1)[0]![0]).toBeCloseTo(1, 4);
  });

  it('blocks, wings and direction decide who runs together; the spread is not used', () => {
    const lit = (extra: Partial<EffectInstance['grouping']>, at: number, n = 4) =>
      levels(
        wave(0, 'cycle', { grouping: grouping(extra), phase: { start: 0, spreadDeg: 200 } }),
        n,
        at,
      ).map((v) => (v > 0.5 ? 1 : 0));
    expect(lit({ blocks: 2 }, 0.25)).toEqual([1, 1, 0, 0]);
    expect(lit({ blocks: 2 }, 0.75)).toEqual([0, 0, 1, 1]);
    expect(lit({ wings: 2 }, 0.25)).toEqual([1, 0, 0, 1]);
    expect(lit({ direction: 'reverse' }, 1 / 8)).toEqual([0, 0, 0, 1]);
    expect(lit({ direction: 'center-out' }, 0.25)).toEqual([0, 1, 1, 0]);
    expect(lit({ direction: 'bounce' }, 0.25)).toEqual([1, 0, 0, 1]);
    // Five: the middle one alone, then pairs outwards.
    expect(lit({ direction: 'center-out' }, 1 / 6, 5)).toEqual([0, 0, 1, 0, 0]);
    expect(lit({ direction: 'center-out' }, 5 / 6, 5)).toEqual([1, 0, 0, 0, 1]);
  });

  describe('spatial effects take turns in the order the fixtures stand', () => {
    // Along x: 3, then 1 and 4 (5 cm apart), then 2 a long way off.
    const spots = [
      { x: 0, y: 0 },
      { x: 9, y: 1 },
      { x: -1, y: 5 },
      { x: 0.05, y: 2 },
    ];
    const at = (
      cycles: number,
      extra: Partial<EffectInstance> = {},
      axis: 'x' | 'y' | 'radial' = 'x',
    ) => {
      const fs = dimmers(4).map((f, i) => ({ ...f, position: { ...spots[i]!, z: 3 } }));
      const ctx = ctxFor(fs, [dimmer]);
      const effect = wave(0, 'cycle', { kind: 'spatial', spatial: { axis, widthM: 4 }, ...extra });
      const out = compileEffect({ ...effect, targets: { fixtureIds: ids(4) } }, ctx)!;
      const under = new Float32Array(ctx.slots.length).fill(0.8);
      const values = new Float32Array(under);
      applyEffect(out, cycles, 1, under, values);
      return [...out.slots].map((s) => Math.round(values[s]! * 1000) / 1000);
    };

    it('one place at a time, evenly; the others wait at the low end', () => {
      expect(at(1 / 6)).toEqual([0, 0, 1, 0]);
      expect(at(3 / 6)).toEqual([1, 0, 0, 1]);
      expect(at(5 / 6)).toEqual([0, 1, 0, 0]);
    });

    it('follows the axis and the reverse direction, not the width', () => {
      expect(at(1 / 8, {}, 'y')).toEqual([1, 0, 0, 0]);
      expect(at(7 / 8, {}, 'y')).toEqual([0, 0, 1, 0]);
      expect(at(7 / 8, {}, 'radial')).toEqual([0, 1, 0, 0]);
      expect(at(1 / 6, { grouping: grouping({ direction: 'reverse' }) })).toEqual([0, 1, 0, 0]);
      expect(at(1 / 6, { spatial: { axis: 'x', widthM: 40 } })).toEqual(at(1 / 6));
    });

    it('100%: all together', () => {
      expect(at(0.5, { overlap: { amount: 1, per: 'cycle' } })).toEqual([1, 1, 1, 1]);
    });
  });

  it('survives serialization, also into another slot layout', () => {
    const ctx = ctxFor(dimmers(3), [dimmer]);
    const out = compileEffect({ ...wave(0.3), targets: { fixtureIds: ids(3) } }, ctx)!;
    const wire = JSON.parse(
      JSON.stringify(serializeProgramEffect(out, ctx.slots)),
    ) as SerializedProgramEffect;
    const back = deserializeProgramEffect(wire, (key) => ctx.index.indexOfKey(key));
    expect(back.window).toBe(out.window);
    expect([...back.waitLow!]).toEqual([1, 1, 1]);
  });
});

describe('serializeProgramEffect / deserializeProgramEffect', () => {
  const colors = [
    { r: 1, g: 0, b: 0, whiteBoost: false },
    { r: 0, g: 0, b: 1, whiteBoost: false },
    { r: 1, g: 1, b: 1, whiteBoost: true },
  ];

  it('round-trips through JSON and evaluates identically with applyEffect', () => {
    const rgb = rgbProfile();
    const fs = [1, 2, 3, 4].map((n) =>
      fixture(n, rgb, { patch: { universe: 1, address: n * 10 } }),
    );
    const ctx = ctxFor(fs, [rgb]);
    const diagnostics: Diagnostic[] = [];
    const effects = compileEffects(
      [
        fx(1, {
          kind: 'color-chase',
          attributes: 'Color',
          colors,
          targets: { fixtureIds: fs.map((f) => f.id) },
          phase: { start: 0, spreadDeg: 360 },
          duty: 0.75,
        }),
        fx(2, {
          targets: { fixtureIds: [fs[0]!.id, fs[1]!.id] },
          attributes: ['ColorAdd_R'],
          waveform: 'triangle',
          phase: { start: 30, spreadDeg: 180 },
        }),
      ],
      ctx,
      diagnostics,
    );
    expect(diagnostics).toEqual([]);
    expect(effects).toHaveLength(2);

    for (const fx of effects) {
      const wire = JSON.parse(
        JSON.stringify(serializeProgramEffect(fx, ctx.slots)),
      ) as SerializedProgramEffect;
      // Plain JSON: arrays, no typed arrays; one key per slot.
      expect(Array.isArray(wire.slots)).toBe(true);
      expect(Array.isArray(wire.phases)).toBe(true);
      expect(Array.isArray(wire.stepValues)).toBe(true);
      expect(wire.slotKeys).toEqual([...fx.slots].map((s) => ctx.slots[s]!.key));
      const back = deserializeProgramEffect(wire, (key) => ctx.index.indexOfKey(key));
      expect([...back.slots]).toEqual([...fx.slots]);
      expect(back.stepValues).toBeInstanceOf(Float32Array);
      for (const cycles of [0, 0.2, 0.5, 0.9, 3.4]) {
        const base = new Float32Array(ctx.slots.length).fill(0.3);
        const x = new Float32Array(base);
        const y = new Float32Array(base);
        applyEffect(fx, cycles, 1, base, x);
        applyEffect(back, cycles, 0.5 + 0.5, base, y);
        expect([...y]).toEqual([...x]);
      }
    }
  });

  it('maps slots by key into another layout and drops slots that do not exist there', () => {
    const rgb = rgbProfile();
    const fs = [fixture(1, rgb), fixture(2, rgb, { patch: { universe: 1, address: 10 } })];
    const ctx = ctxFor(fs, [rgb]);
    const [chase] = compileEffects(
      [
        fx(1, {
          kind: 'color-chase',
          attributes: 'Color',
          colors,
          targets: { fixtureIds: fs.map((f) => f.id) },
        }),
      ],
      ctx,
      [],
    );
    const wire = serializeProgramEffect(chase!, ctx.slots);
    // A layout that holds only the second fixture's slots, in another order.
    const keys = wire.slotKeys.filter((k) => k.startsWith(fs[1]!.id)).reverse();
    const back = deserializeProgramEffect(wire, (key) => keys.indexOf(key));
    expect(back.slots.length).toBe(keys.length);
    expect(back.stepValues.length).toBe(keys.length * wire.steps);
    expect(back.phases.length).toBe(keys.length);
  });
});

describe('FX presets', () => {
  const fxPreset = {
    ...preset(1, 'All', {}),
    effects: [fx(7, { targets: { fixtureIds: [fid(2)] } })],
  };

  it('a referenced FX preset appends its effects with a derived id', () => {
    const fs = dimmers(3);
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1), Color: presetRef(1) } }, { effects: [fx(1)] }),
    ]);
    const { program, diagnostics } = compileProgram(
      compileInput({ fixtures: fs, profiles: [dimmer], presets: [fxPreset], cuelists: [list] }),
    );
    expect(diagnostics).toEqual([]);
    const effects = program.cuelists[0]!.cues[0]!.effects;
    expect(effects.map((e) => e.id)).toEqual([`${fxPreset.id}:${eid(7)}`, eid(1)]);
    expect([...effects[0]!.slots]).toEqual([1]);
  });

  it('a tracking cue keeps the preset effects while the reference tracks', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Color: presetRef(1) } }),
      cue(2, {}, { mode: 'tracking' }),
      cue(3, { [fid(1)]: { Dimmer: raw(1) } }),
    ]);
    const { program } = compileProgram(
      compileInput({
        fixtures: dimmers(3),
        profiles: [dimmer],
        presets: [fxPreset],
        cuelists: [list],
      }),
    );
    const n = program.cuelists[0]!.cues.map((c) => c.effects.length);
    expect(n).toEqual([1, 1, 0]);
  });

  it('follows nested presets once, even with cycles', () => {
    const inner = {
      ...preset(2, 'All', { byFixture: { [fid(1)]: { Color: presetRef(3) } } }),
      effects: [fx(8)],
    };
    const outer = {
      ...preset(3, 'All', { byFixture: { [fid(1)]: { Color: presetRef(2) } } }),
      effects: [fx(9)],
    };
    const ctx = ctxFor(dimmers(1), [dimmer], { presets: [inner, outer] });
    const out = compilePresetEffects({ [fid(1)]: { Color: presetRef(2) } }, ctx);
    expect(out.map((e) => e.id)).toEqual([`${inner.id}:${eid(8)}`, `${outer.id}:${eid(9)}`]);
  });

  it('resolveCueState reports effects (presets first, with sources) and compiled effects', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Color: presetRef(1) } }, { effects: [fx(1)] }),
      cue(2, {}, { mode: 'tracking' }),
    ]);
    const ctx = ctxFor(dimmers(3), [dimmer], { presets: [fxPreset] });
    const state = resolveCueState(list, list.cues[1]!.id, ctx)!;
    const tracked = { kind: 'tracked', cueId: list.cues[0]!.id, cueNumber: '1' };
    expect(state.effects.map((e) => [e.effect.id, e.presetId, e.source])).toEqual([
      [`${fxPreset.id}:${eid(7)}`, fxPreset.id, tracked],
      [eid(1), undefined, tracked],
    ]);
    expect(state.programEffects.map((e) => e.id)).toEqual([`${fxPreset.id}:${eid(7)}`, eid(1)]);
  });

  describe('effects without targets follow the fixtures that reference the preset', () => {
    const following = {
      ...preset(4, 'Effects', {}),
      effects: [fx(5, { targets: {}, phase: { start: 0, spreadDeg: 180 } })],
    };

    it('run on the referencing fixtures, in the order they reference it', () => {
      const ctx = ctxFor(dimmers(4), [dimmer], { presets: [following] });
      const out = compilePresetEffects(
        { [fid(3)]: { Preset_Effects: presetRef(4) }, [fid(1)]: { Preset_Effects: presetRef(4) } },
        ctx,
      );
      expect(out.map((e) => e.id)).toEqual([`${following.id}:${eid(5)}`]);
      expect([...out[0]!.slots]).toEqual([2, 0]);
      // The spread runs across the referencing fixtures in that order (180° over two: 90° apart).
      expect([...out[0]!.phases]).toEqual([0, 0.25]);
    });

    it('are left out when no fixture references the preset directly or through another', () => {
      const ctx = ctxFor(dimmers(2), [dimmer], { presets: [following] });
      expect(expandPresetEffects(new Map([[following.id, true]]), ctx)).toEqual([]);
      const holder = preset(5, 'All', { byFixture: { [fid(2)]: { Color: presetRef(4) } } });
      const nested = ctxFor(dimmers(2), [dimmer], { presets: [following, holder] });
      const out = compilePresetEffects({ [fid(2)]: { Color: presetRef(5) } }, nested);
      // A nested preset's effect runs on the fixtures of the preset that holds it.
      expect(out.map((e) => [e.id, [...e.slots]])).toEqual([[`${following.id}:${eid(5)}`, [1]]]);
    });

    it('compile per cue on the fixtures each cue references the preset on', () => {
      const list = cuelist([
        cue(1, { [fid(1)]: { Preset_Effects: presetRef(4) } }),
        cue(2, { [fid(2)]: { Preset_Effects: presetRef(4) } }, { mode: 'tracking' }),
      ]);
      const { program, diagnostics } = compileProgram(
        compileInput({
          fixtures: dimmers(2),
          profiles: [dimmer],
          presets: [following],
          cuelists: [list],
        }),
      );
      expect(diagnostics).toEqual([]);
      const slots = program.cuelists[0]!.cues.map((c) => c.effects.map((e) => [...e.slots]));
      expect(slots).toEqual([[[0]], [[0, 1]]]);
      const state = resolveCueState(
        list,
        list.cues[1]!.id,
        ctxFor(dimmers(2), [dimmer], {
          presets: [following],
        }),
      )!;
      expect(state.effects[0]?.effect.targets).toEqual({ fixtureIds: [fid(1), fid(2)] });
    });
  });
});

describe('performance', () => {
  it('compiles 100 cues x 5 effects on 500 fixtures quickly', () => {
    const fs = dimmers(500);
    const effects = Array.from({ length: 5 }, (_, i) =>
      fx(i + 1, {
        targets: { fixtureIds: ids(500) },
        phase: { start: 0, spreadDeg: 360 },
        grouping: grouping({ wings: 2 }),
      }),
    );
    const cues = Array.from({ length: 100 }, (_, i) =>
      cue(
        i + 1,
        { [fid(1)]: { Dimmer: raw(1) } },
        // blocked cues with their own copies force a compile for each
        { effects: effects.map((e) => ({ ...e })) },
      ),
    );
    const start = performance.now();
    const { program } = compileProgram(
      compileInput({ fixtures: fs, profiles: [dimmer], cuelists: [cuelist(cues)] }),
    );
    const ms = performance.now() - start;
    expect(program.cuelists[0]!.cues[99]!.effects).toHaveLength(5);
    expect(ms).toBeLessThan(5000);
  });
});
