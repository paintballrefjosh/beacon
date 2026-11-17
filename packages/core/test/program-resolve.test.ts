import { describe, expect, it } from 'vitest';
import {
  lookToValues,
  resolveCuelist,
  resolveCuelistValues,
  resolveCueState,
} from '../src/index.js';
import {
  ch,
  ctxFor,
  cue,
  cuelist,
  fid,
  fixture,
  presetRef,
  preset,
  profile,
  raw,
} from './program-helpers.js';

const rec = { kind: 'recorded' };
const tracked = (n: number) => ({ kind: 'tracked', cueId: cue(n).id, cueNumber: String(n) });

describe('resolveCuelist', () => {
  it('blocked cues contain exactly their own values', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1), Pan: raw(0.5) } }),
      cue(2, { [fid(2)]: { Dimmer: raw(0.5) } }),
    ]);
    const r = resolveCuelist(list);
    expect(Object.keys(r.cues[0]!.look)).toEqual([fid(1)]);
    expect(r.cues[0]!.look[fid(1)]).toEqual({
      Dimmer: { value: raw(1), source: rec },
      Pan: { value: raw(0.5), source: rec },
    });
    expect(Object.keys(r.cues[1]!.look)).toEqual([fid(2)]);
    expect(r.fixtureIds).toEqual([fid(1), fid(2)]);
  });

  it('tracking cues overlay the previous look and carry sources', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1), Pan: raw(0.1) }, [fid(2)]: { Dimmer: raw(0.4) } }),
      cue(2, { [fid(1)]: { Dimmer: raw(0.5) } }, { mode: 'tracking' }),
      cue(3, { [fid(3)]: { Dimmer: raw(0.9) } }, { mode: 'tracking' }),
    ]);
    const r = resolveCuelist(list);
    expect(r.cues[1]!.look[fid(1)]).toEqual({
      Dimmer: { value: raw(0.5), source: rec },
      Pan: { value: raw(0.1), source: tracked(1) },
    });
    expect(r.cues[1]!.look[fid(2)]).toEqual({ Dimmer: { value: raw(0.4), source: tracked(1) } });
    // cue 3 keeps tracking cue 2's overlay, and values keep the cue that recorded them
    expect(r.cues[2]!.look[fid(1)]).toEqual({
      Dimmer: { value: raw(0.5), source: tracked(2) },
      Pan: { value: raw(0.1), source: tracked(1) },
    });
    expect(r.cues[2]!.look[fid(2)]!['Dimmer']!.source).toEqual(tracked(1));
    expect(r.cues[2]!.look[fid(3)]).toEqual({ Dimmer: { value: raw(0.9), source: rec } });
    // earlier cues are unchanged by later tracking
    expect(r.cues[0]!.look[fid(1)]!['Dimmer']!.value).toEqual(raw(1));
  });

  it('a tracking cue at the start of the list starts from empty (all recorded)', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1) } }, { mode: 'tracking' }),
      cue(2, { [fid(2)]: { Dimmer: raw(1) } }, { mode: 'tracking' }),
    ]);
    const r = resolveCuelist(list);
    expect(r.cues[0]!.look[fid(1)]!['Dimmer']!.source).toEqual(rec);
    expect(r.cues[1]!.look[fid(1)]!['Dimmer']!.source).toEqual(tracked(1));
    expect(r.cues[1]!.look[fid(2)]!['Dimmer']!.source).toEqual(rec);
  });

  it('a blocked cue after tracking cues resets the look; tracking after it tracks from it', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1) } }),
      cue(2, { [fid(1)]: { Pan: raw(0.2) } }, { mode: 'tracking' }),
      cue(3, { [fid(2)]: { Dimmer: raw(0.3) } }),
      cue(4, { [fid(2)]: { Pan: raw(0.8) } }, { mode: 'tracking' }),
    ]);
    const r = resolveCuelist(list);
    expect(Object.keys(r.cues[2]!.look)).toEqual([fid(2)]);
    expect(r.cues[3]!.look[fid(1)]).toBeUndefined();
    expect(r.cues[3]!.look[fid(2)]).toEqual({
      Dimmer: { value: raw(0.3), source: tracked(3) },
      Pan: { value: raw(0.8), source: rec },
    });
  });

  it('shares unchanged fixture records between consecutive tracking cues and is JSON-friendly', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1) } }),
      cue(2, { [fid(2)]: { Dimmer: raw(1) } }, { mode: 'tracking' }),
      cue(3, { [fid(2)]: { Dimmer: raw(0) } }, { mode: 'tracking' }),
    ]);
    const r = resolveCuelist(list);
    expect(r.cues[2]!.look[fid(1)]).toBe(r.cues[1]!.look[fid(1)]);
    const json = JSON.parse(JSON.stringify(r.cues[2]!.look)) as unknown;
    expect(json).toEqual(r.cues[2]!.look);
  });

  it('ignores fixtures with empty value sets', () => {
    const r = resolveCuelist(cuelist([cue(1, { [fid(1)]: {} })]));
    expect(r.cues[0]!.look).toEqual({});
    expect(r.fixtureIds).toEqual([]);
  });

  it('upTo limits the pass; empty cuelist resolves to nothing', () => {
    const list = cuelist([cue(1), cue(2), cue(3)]);
    expect(resolveCuelist(list, { upTo: 1 }).cues).toHaveLength(2);
    expect(resolveCuelist(cuelist([])).cues).toEqual([]);
  });

  it('releases fixtures not in a blocked cue (release mode)', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1) }, [fid(2)]: { Dimmer: raw(1) } }),
      cue(2, { [fid(1)]: { Dimmer: raw(0.5) } }),
    ]);
    const r = resolveCuelist(list);
    expect(r.cues[0]!.released).toEqual([]);
    expect(r.cues[1]!.released).toEqual([fid(2)]);
    expect(r.cues[1]!.held).toEqual({});
  });

  it('holds fixtures from the previous cue in hold mode (chained across cues)', () => {
    const list = cuelist(
      [
        cue(1, { [fid(1)]: { Dimmer: raw(1) }, [fid(2)]: { Dimmer: raw(0.7) } }),
        cue(2, { [fid(1)]: { Dimmer: raw(0.5) } }),
        cue(3, { [fid(1)]: { Dimmer: raw(0.2) } }),
        cue(4, { [fid(2)]: { Dimmer: raw(0.1) } }),
      ],
      { unrecordedFixtures: 'hold' },
    );
    const r = resolveCuelist(list);
    expect(r.cues[1]!.held[fid(2)]).toEqual({ Dimmer: { value: raw(0.7), source: rec } });
    expect(r.cues[2]!.held[fid(2)]).toEqual({ Dimmer: { value: raw(0.7), source: rec } });
    expect(r.cues[1]!.released).toEqual([]);
    // fixture 1 is held in cue 4 with the value from cue 3
    expect(r.cues[3]!.held[fid(1)]!['Dimmer']!.value).toEqual(raw(0.2));
  });

  it('hold mode with nothing to hold yet reports the fixture as released', () => {
    const list = cuelist(
      [cue(1, { [fid(1)]: { Dimmer: raw(1) } }), cue(2, { [fid(2)]: { Dimmer: raw(1) } })],
      { unrecordedFixtures: 'hold' },
    );
    const r = resolveCuelist(list);
    expect(r.cues[0]!.released).toEqual([fid(2)]);
    expect(Object.keys(r.cues[1]!.held)).toEqual([fid(1)]);
  });

  it('tracking cues never release tracked fixtures', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1) }, [fid(2)]: { Dimmer: raw(1) } }),
      cue(2, { [fid(1)]: { Dimmer: raw(0) } }, { mode: 'tracking' }),
    ]);
    expect(resolveCuelist(list).cues[1]!.released).toEqual([]);
  });
});

describe('resolveCuelistValues', () => {
  it('matches resolveCuelist without the sources', () => {
    const list = cuelist([
      cue(1, { [fid(1)]: { Dimmer: raw(1), Pan: raw(0.1) }, [fid(2)]: { Dimmer: raw(0.4) } }),
      cue(
        2,
        { [fid(1)]: { Dimmer: raw(0.5) }, [fid(3)]: { Dimmer: raw(0.2) } },
        { mode: 'tracking' },
      ),
      cue(3, { [fid(2)]: { Pan: raw(0.9) } }, { mode: 'tracking' }),
      cue(4, { [fid(3)]: { Dimmer: raw(1) } }),
      cue(5, { [fid(3)]: { Pan: raw(0.3) }, [fid(4)]: {} }, { mode: 'tracking' }),
    ]);
    const full = resolveCuelist(list).cues.map((c) =>
      Object.fromEntries(Object.entries(c.look).map(([f, look]) => [f, lookToValues(look)])),
    );
    expect(resolveCuelistValues(list)).toEqual(full);
  });
});

describe('resolveCueState', () => {
  const p = profile([
    ch(0, 'Dimmer'),
    ch(1, 'ColorAdd_R'),
    ch(2, 'ColorAdd_G'),
    ch(3, 'ColorAdd_B'),
  ]);
  const f1 = fixture(1, p);
  const f2 = fixture(2, p);
  const pr = preset(1, 'Color', {
    byProfile: {
      [p.id]: { Color: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } } },
    },
  });
  const ctx = ctxFor([f1, f2], [p], { presets: [pr] });

  it('returns look, numeric slot values by slot key, and released fixtures', () => {
    const list = cuelist([
      cue(1, { [f1.id]: { Dimmer: raw(1), Pre: presetRef(1) }, [f2.id]: { Dimmer: raw(0.5) } }),
      cue(2, { [f1.id]: { Dimmer: raw(0.25) } }, { mode: 'tracking' }),
      cue(3, { [f2.id]: { Dimmer: raw(1) } }),
    ]);
    const s2 = resolveCueState(list, list.cues[1]!.id, ctx)!;
    expect(s2.cueIndex).toBe(1);
    expect(s2.look[f1.id]!['Pre']!.source).toEqual(tracked(1));
    expect(s2.slotValues).toEqual({
      [`${f1.id}/Dimmer`]: 0.25,
      [`${f1.id}/ColorAdd_R`]: 1,
      [`${f1.id}/ColorAdd_G`]: 0,
      [`${f1.id}/ColorAdd_B`]: 0,
      [`${f2.id}/Dimmer`]: 0.5,
    });
    expect(s2.released).toEqual([]);

    const s3 = resolveCueState(list, list.cues[2]!.id, ctx)!;
    expect(s3.released).toEqual([f1.id]);
    expect(s3.slotValues).toEqual({ [`${f2.id}/Dimmer`]: 1 });
    expect(JSON.parse(JSON.stringify(s3)) as unknown).toEqual(s3);
  });

  it('reports held values in hold mode and collects diagnostics', () => {
    const list = cuelist(
      [
        cue(1, { [f1.id]: { Dimmer: raw(0.6), Pre: presetRef(42) } }),
        cue(2, { [f2.id]: { Dimmer: raw(1) } }),
      ],
      { unrecordedFixtures: 'hold' },
    );
    const s1 = resolveCueState(list, list.cues[0]!.id, ctx)!;
    expect(s1.diagnostics.some((d) => d.ref?.presetId?.endsWith('00000042'))).toBe(true);
    const s2 = resolveCueState(list, list.cues[1]!.id, ctx)!;
    expect(s2.held[f1.id]).toBeDefined();
    expect(s2.heldSlotValues[`${f1.id}/Dimmer`]).toBeCloseTo(0.6);
    expect(s2.slotValues).toEqual({ [`${f2.id}/Dimmer`]: 1 });
  });

  it('returns undefined for an unknown cue', () => {
    expect(resolveCueState(cuelist([cue(1)]), 'nope', ctx)).toBeUndefined();
  });
});
