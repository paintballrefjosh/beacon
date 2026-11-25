import { describe, expect, it } from 'vitest';
import { compileProgram, DIMMER_CURVE_IDS } from '../src/index.js';
import type { Cue, CueId, Fixture } from '../src/index.js';
import {
  ch,
  color,
  compileInput,
  cue,
  cuelist,
  fid,
  fixture,
  preset,
  presetRef,
  profile,
  raw,
  rgbProfile,
  tid,
} from './program-helpers.js';

describe('compileProgram', () => {
  const p = profile([ch(0, 'Dimmer'), ch(1, 'Pan', { resolution: 16 })]);
  const f1 = fixture(1, p);
  const f2 = fixture(2, p, { patch: { universe: 1, address: 20 } });

  it('emits sorted typed slots/values and maps cuelist fields', () => {
    const list = cuelist(
      [cue(1, { [f2.id]: { Pan: raw(0.5), Dimmer: raw(1) }, [f1.id]: { Pan: raw(0.25) } })],
      {
        priority: 3,
        intensityMerge: 'LTP',
        unrecordedFixtures: 'hold',
        wrap: true,
        masterLevel: 0.5,
      },
    );
    const { program, diagnostics } = compileProgram(
      compileInput({ version: 7, fixtures: [f1, f2], profiles: [p], cuelists: [list] }),
    );
    expect(diagnostics).toEqual([]);
    expect(program.version).toBe(7);
    expect(program.slots).toHaveLength(4);
    const c = program.cuelists[0]!;
    expect(c).toMatchObject({
      id: list.id,
      priority: 3,
      intensityMerge: 'LTP',
      unrecordedFixtures: 'hold',
      wrap: true,
      masterLevel: 0.5,
      releaseTimeSec: 2,
    });
    const pc = c.cues[0]!;
    expect(pc.slots).toBeInstanceOf(Int32Array);
    expect(pc.values).toBeInstanceOf(Float32Array);
    expect([...pc.slots]).toEqual([1, 2, 3]);
    expect([...pc.values]).toEqual([0.25, 1, 0.5]);
    expect(program.settings).toEqual({ backTimeSec: null, backFromFirst: 'stay', snapAt: 0 });
  });

  it("resolves what Back does on the first cue: the cuelist's own choice, else the general setting", () => {
    const lists = [
      cuelist([cue(1, { [f1.id]: { Dimmer: raw(1) } })], { backFromFirst: 'default' }),
      cuelist([cue(1, { [f1.id]: { Dimmer: raw(1) } })], { backFromFirst: 'last' }),
      cuelist([cue(1, { [f1.id]: { Dimmer: raw(1) } })], { backFromFirst: 'stay' }),
    ];
    const compile = (general: 'stay' | 'release' | 'last') =>
      compileProgram(
        compileInput({
          fixtures: [f1],
          profiles: [p],
          cuelists: lists.map((l, i) => ({ ...l, id: tid('cuelist', i + 1), number: i + 1 })),
          settings: { backTimeSec: null, backFromFirst: general, snapAt: 0 },
        }),
      ).program;
    expect(compile('stay').cuelists.map((l) => l.backFromFirst)).toEqual(['stay', 'last', 'stay']);
    const released = compile('release');
    expect(released.cuelists.map((l) => l.backFromFirst)).toEqual(['release', 'last', 'stay']);
    expect(released.settings.backFromFirst).toBe('release');
  });

  it('resolves tracking: later cues carry earlier values', () => {
    const list = cuelist([
      cue(1, { [f1.id]: { Dimmer: raw(1), Pan: raw(0.5) } }),
      cue(2, { [f1.id]: { Dimmer: raw(0) } }, { mode: 'tracking' }),
    ]);
    const { program } = compileProgram(
      compileInput({ fixtures: [f1], profiles: [p], cuelists: [list] }),
    );
    const c2 = program.cuelists[0]!.cues[1]!;
    expect([...c2.slots]).toEqual([0, 1]);
    expect([...c2.values]).toEqual([0, 0.5]);
  });

  it('expands presets and colors, and scales emitters of a virtual-dimmer fixture', () => {
    const rgb = rgbProfile();
    const f = fixture(1, rgb);
    const red = preset(1, 'Color', {
      byProfile: { [rgb.id]: { Color: color(1, 0, 0) } },
    });
    const list = cuelist([cue(1, { [f.id]: { Dimmer: raw(0.8), Pre: presetRef(1) } })]);
    const { program, diagnostics } = compileProgram(
      compileInput({ fixtures: [f], profiles: [rgb], presets: [red], cuelists: [list] }),
    );
    expect(diagnostics).toEqual([]);
    expect(program.slots.map((s) => s.attribute)).toEqual([
      'ColorAdd_R',
      'ColorAdd_G',
      'ColorAdd_B',
      'Dimmer',
    ]);
    const c = program.cuelists[0]!.cues[0]!;
    expect([...c.slots]).toEqual([0, 1, 2, 3]);
    expect(Array.from(c.values, (v) => Math.round(v * 100) / 100)).toEqual([1, 0, 0, 0.8]);
  });

  it('maps timing with the default and curve', () => {
    const c1 = cue(1);
    const c2 = cue(
      2,
      {},
      {
        timing: {
          fadeSec: 3,
          curve: 'ease',
        },
        trigger: { kind: 'follow', waitSec: 4 },
        markEnabled: false,
        name: 'Second',
      },
    );
    const c3 = cue(3, {}, { trigger: { kind: 'wait', waitSec: 2 } });
    const { program } = compileProgram(compileInput({ cuelists: [cuelist([c1, c2, c3])] }));
    const [a, b, c] = program.cuelists[0]!.cues;
    expect(a!.timing).toEqual({ fadeSec: 2, curve: 'linear' });
    expect(b!.timing).toEqual({ fadeSec: 3, curve: 'ease' });
    expect(b!.trigger).toEqual({ kind: 'follow', waitSec: 4 });
    expect(b).toMatchObject({ markEnabled: false, name: 'Second', number: '2' });
    expect(c!.trigger).toEqual({ kind: 'wait', waitSec: 2 });
    expect(a!.trigger).toEqual({ kind: 'go' });
  });

  it('resolves links to indexes and diagnoses missing targets', () => {
    const c1 = cue(1, {}, { link: { cueId: tid<CueId>('cue', 300), loopCount: 3 } });
    const c2 = cue(2, {}, { link: { cueId: tid<CueId>('cue', 100) } });
    const c3 = cue(3, {}, { link: { cueId: tid<CueId>('cue', 999) } });
    const { program, diagnostics } = compileProgram(
      compileInput({ cuelists: [cuelist([c1, c2, c3])] }),
    );
    const cues = program.cuelists[0]!.cues;
    expect(cues[0]!.link).toEqual({ cueIndex: 2, loopCount: 3 });
    expect(cues[1]!.link).toEqual({ cueIndex: 0, loopCount: null });
    expect(cues[2]!.link).toBeNull();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: 'warning',
      ref: { cueId: c3.id, cuelistId: program.cuelists[0]!.id },
    });
  });

  it('compiles timecode triggers as go with a diagnostic', () => {
    const c1 = cue(1, {}, { trigger: { kind: 'timecode', frame: '01:00:00:00' } });
    const { program, diagnostics } = compileProgram(compileInput({ cuelists: [cuelist([c1])] }));
    expect(program.cuelists[0]!.cues[0]!.trigger).toEqual({ kind: 'go' });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toMatch(/timecode/);
  });

  it('timecode enabled: no warning, cues indexed for the timecode service, still GO', () => {
    const c1 = cue(1, {}, { trigger: { kind: 'timecode', frame: '00:00:01:00' } });
    const c2 = cue(2, {}, { trigger: { kind: 'timecode', frame: '00:00:02:00' } });
    const c3 = cue(3);
    const timecode = { enabled: true, source: 'internal', followMode: 'chase' as const };
    const {
      program,
      diagnostics,
      timecode: index,
    } = compileProgram(compileInput({ cuelists: [cuelist([c1, c2, c3], { timecode })] }));
    expect(diagnostics).toEqual([]);
    expect(program.cuelists[0]!.cues.map((c) => c.trigger)).toEqual([
      { kind: 'go' },
      { kind: 'go' },
      { kind: 'go' },
    ]);
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({ cuelistNumber: 1, timecode });
    expect(index[0]!.cues.map((c) => [c.cueNumber, c.frame])).toEqual([
      ['1', '00:00:01:00'],
      ['2', '00:00:02:00'],
    ]);
  });

  it('timecode enabled: invalid frames and shared frames are diagnosed', () => {
    const c1 = cue(1, {}, { trigger: { kind: 'timecode', frame: '00:00:00:25' } });
    const c2 = cue(2, {}, { trigger: { kind: 'timecode', frame: '00:00:01:00' } });
    const c3 = cue(3, {}, { trigger: { kind: 'timecode', frame: '00:00:01:00' } });
    const { diagnostics, timecode } = compileProgram(
      compileInput({
        cuelists: [
          cuelist([c1, c2, c3], {
            timecode: { enabled: true, source: 'internal', rate: 24, followMode: 'trigger' },
          }),
        ],
      }),
    );
    expect(diagnostics.map((d) => d.message)).toEqual([
      expect.stringMatching(/Cue 1: invalid timecode "00:00:00:25"/),
      expect.stringMatching(/Cue 3 shares timecode 00:00:01:00 with cue 2/),
    ]);
    expect(timecode[0]!.cues.map((c) => c.cueNumber)).toEqual(['2', '3']);
  });

  it('timecode disabled: the cuelist is not indexed', () => {
    const c1 = cue(1, {}, { trigger: { kind: 'timecode', frame: '00:00:01:00' } });
    const { timecode } = compileProgram(
      compileInput({
        cuelists: [
          cuelist([c1], { timecode: { enabled: false, source: 'internal', followMode: 'chase' } }),
        ],
      }),
    );
    expect(timecode).toEqual([]);
  });

  it('collects diagnostics: dangling preset, unknown fixture, missing profile (deduped)', () => {
    const orphan = fixture(5, profile([ch(0, 'Dimmer')]));
    const list = cuelist([
      cue(1, {
        [f1.id]: { Pre: presetRef(9) },
        [fid(77)]: { Dimmer: raw(1) },
        [orphan.id]: { Dimmer: raw(1) },
      }),
      cue(2, { [f1.id]: { Pre: presetRef(9) } }, { mode: 'tracking' }),
    ]);
    const { program, diagnostics } = compileProgram(
      compileInput({ fixtures: [f1, orphan], profiles: [p], cuelists: [list] }),
    );
    expect(program.cuelists[0]!.cues).toHaveLength(2);
    const messages = diagnostics.map((d) => d.message);
    expect(messages.some((m) => m.includes('missing profile'))).toBe(true);
    expect(messages.some((m) => m.includes('Preset') && m.includes('not found'))).toBe(true);
    expect(messages.some((m) => m.includes('Unknown fixture'))).toBe(true);
    // the same missing preset is reported once per cue (ref differs), not per entry
    expect(diagnostics.filter((d) => d.ref?.presetId).length).toBeLessThanOrEqual(2);
  });

  it('sorts an unsorted cue list by cue number and resolves links against it', () => {
    const c1 = cue(1, { [f1.id]: { Dimmer: raw(1) } });
    const c2 = cue(1.5, { [f1.id]: { Dimmer: raw(0.5) } }, { id: tid<CueId>('cue', 150) });
    const c10 = cue(10, {}, { link: { cueId: c1.id } });
    const { program } = compileProgram(
      compileInput({
        fixtures: [f1],
        profiles: [p],
        cuelists: [cuelist([c10, c2, c1] as Cue[])],
      }),
    );
    expect(program.cuelists[0]!.cues.map((c) => c.number)).toEqual(['1', '1.5', '10']);
    expect(program.cuelists[0]!.cues[2]!.link).toEqual({ cueIndex: 0, loopCount: null });
  });

  it('applies the dimmer curve to intensity slots', () => {
    const f = fixture(1, p, { dimmerCurve: 's-curve' });
    const { program } = compileProgram(compileInput({ fixtures: [f], profiles: [p] }));
    expect(program.slots[0]?.curve).toBe(DIMMER_CURVE_IDS['s-curve']);
  });

  it('survives structured clone (worker postMessage)', () => {
    const list = cuelist([cue(1, { [f1.id]: { Dimmer: raw(1) } })]);
    const { program } = compileProgram(
      compileInput({ fixtures: [f1], profiles: [p], cuelists: [list] }),
    );
    const clone = structuredClone(program);
    expect([...clone.cuelists[0]!.cues[0]!.values]).toEqual([1]);
  });

  it('compiles 1,000 fixtures x 100 cues in under a second', () => {
    const big = profile([
      ch(0, 'Dimmer'),
      ch(1, 'ColorAdd_R'),
      ch(2, 'ColorAdd_G'),
      ch(3, 'ColorAdd_B'),
      ch(4, 'Pan', { resolution: 16 }),
      ch(6, 'Tilt', { resolution: 16 }),
    ]);
    const fixtures: Fixture[] = [];
    for (let i = 1; i <= 1000; i++) {
      fixtures.push(
        fixture(i, big, {
          patch: { universe: Math.floor((i - 1) / 50) + 1, address: ((i - 1) % 50) * 10 + 1 },
        }),
      );
    }
    const cues: Cue[] = [];
    for (let c = 1; c <= 100; c++) {
      const values: Record<string, Record<string, ReturnType<typeof raw>>> = {};
      for (const f of fixtures) {
        values[f.id] = {
          Dimmer: raw((c % 10) / 10),
          ColorAdd_R: raw(0.5),
          ColorAdd_G: raw(0.25),
          ColorAdd_B: raw(0.1),
          Pan: raw(0.5),
          Tilt: raw(0.5),
        };
      }
      cues.push(cue(c, values));
    }
    const input = compileInput({ fixtures, profiles: [big], cuelists: [cuelist(cues)] });
    const start = Date.now();
    const { program, diagnostics } = compileProgram(input);
    const elapsed = Date.now() - start;
    expect(diagnostics).toEqual([]);
    expect(program.cuelists[0]!.cues).toHaveLength(100);
    expect(program.cuelists[0]!.cues[0]!.slots).toHaveLength(6000);
    expect(elapsed).toBeLessThan(1000);
  });
});
