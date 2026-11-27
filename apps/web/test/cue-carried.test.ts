import type { Fixture } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { buildCueLook, carriedCount, isCarried, withoutCarried } from '../src/lib/cue-look.js';
import type { FixtureLookRows } from '../src/lib/cue-look.js';
import { makeCue, makeCuelist } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const raw = (value: number) => ({ kind: 'raw' as const, value });

describe('carried values (tracking)', () => {
  const profile = makeProfile();
  const mk = (number: number): Fixture =>
    makeFixture(profile, {
      number,
      name: `F${number}`,
      universe: 1,
      address: number * 10,
      modeIndex: 1,
    });
  const a = mk(1);
  const b = mk(2);
  const c = mk(3);

  const rows = (look: FixtureLookRows[] | null, fixture: Fixture) =>
    (look?.find((g) => g.fixtureId === fixture.id)?.rows ?? []).map((r) => [
      r.key,
      r.state,
      r.from?.cueNumber ?? null,
      r.value.kind === 'raw' ? r.value.value : null,
    ]);

  // 1 blocked (A dimmer + red, B dimmer), 2 tracking sets A dimmer, 3 tracking sets A red and B
  // dimmer, 4 tracking sets nothing for A.
  const list = makeCuelist(1, 'Set', (id) => [
    makeCue(id, '1', {
      values: { [a.id]: { Dimmer: raw(1), ColorAdd_R: raw(1) }, [b.id]: { Dimmer: raw(0.5) } },
    }),
    makeCue(id, '2', { mode: 'tracking', values: { [a.id]: { Dimmer: raw(0.8) } } }),
    makeCue(id, '3', {
      mode: 'tracking',
      values: { [a.id]: { ColorAdd_R: raw(0.2) }, [b.id]: { Dimmer: raw(0.9) } },
    }),
    makeCue(id, '4', { mode: 'tracking', values: { [c.id]: { Dimmer: raw(1) } } }),
  ]);
  const cueId = (n: number) => list.cues[n - 1]?.id ?? '';
  const look = (n: number) => buildCueLook(list, cueId(n), [a, b, c], [profile]);

  it('has nothing carried in the first cue', () => {
    expect(carriedCount(look(1) ?? [])).toBe(0);
    expect(rows(look(1), a).every((r) => r[1] === 'recorded')).toBe(true);
  });

  it('carries values from several cues back, naming the cue that set each', () => {
    // Cue 4 sets only C: A's dimmer comes from cue 2, its red from cue 3, B's dimmer from cue 3.
    expect(rows(look(4), a)).toEqual([
      ['Dimmer', 'tracked', '2', 0.8],
      ['ColorAdd_R', 'tracked', '3', 0.2],
    ]);
    expect(rows(look(4), b)).toEqual([['Dimmer', 'tracked', '3', 0.9]]);
    expect(rows(look(4), c)).toEqual([['Dimmer', 'recorded', null, 1]]);
    expect(carriedCount(look(4) ?? [])).toBe(3);
  });

  it('shows a value the cue sets over the one it would carry', () => {
    // Cue 2 overrides A's dimmer and still carries A's red from cue 1.
    expect(rows(look(2), a)).toEqual([
      ['Dimmer', 'recorded', null, 0.8],
      ['ColorAdd_R', 'tracked', '1', 1],
    ]);
    expect(rows(look(2), b)).toEqual([['Dimmer', 'tracked', '1', 0.5]]);
  });

  it('carries nothing past a blocked cue and shows what it leaves out as released', () => {
    const blocked = makeCuelist(1, 'B', (id) => [
      makeCue(id, '1', { values: { [a.id]: { Dimmer: raw(1) }, [b.id]: { Dimmer: raw(1) } } }),
      makeCue(id, '2', { mode: 'tracking', values: { [a.id]: { Dimmer: raw(0.4) } } }),
      makeCue(id, '3', { mode: 'blocked', values: { [a.id]: { ColorAdd_G: raw(1) } } }),
    ]);
    const third = buildCueLook(blocked, blocked.cues[2]?.id ?? '', [a, b], [profile]) ?? [];
    expect(carriedCount(third)).toBe(0);
    expect(third.find((g) => g.fixtureId === a.id)?.rows.map((r) => r.key)).toEqual(['ColorAdd_G']);
    expect(third.find((g) => g.fixtureId === b.id)?.state).toBe('released');
    // A tracking cue after the blocked one starts from the blocked cue's own values only.
    const next = makeCuelist(1, 'N', (id) => [
      makeCue(id, '1', { values: { [a.id]: { Dimmer: raw(1), ColorAdd_R: raw(1) } } }),
      makeCue(id, '2', { mode: 'blocked', values: { [a.id]: { Dimmer: raw(0.3) } } }),
      makeCue(id, '3', { mode: 'tracking', values: { [b.id]: { Dimmer: raw(1) } } }),
    ]);
    const after = buildCueLook(next, next.cues[2]?.id ?? '', [a, b], [profile]);
    expect(rows(after, a)).toEqual([['Dimmer', 'tracked', '2', 0.3]]);
  });

  it('counts values held from the previous cue as carried', () => {
    const held = makeCuelist(
      1,
      'H',
      (id) => [
        makeCue(id, '1', { values: { [a.id]: { Dimmer: raw(1) }, [b.id]: { Dimmer: raw(1) } } }),
        makeCue(id, '2', { mode: 'blocked', values: { [a.id]: { Dimmer: raw(0.2) } } }),
      ],
      { unrecordedFixtures: 'hold' },
    );
    const second = buildCueLook(held, held.cues[1]?.id ?? '', [a, b], [profile]) ?? [];
    expect(second.find((g) => g.fixtureId === b.id)?.rows.every(isCarried)).toBe(true);
    expect(carriedCount(second)).toBe(1);
  });

  it('keeps carried and own values apart: withoutCarried leaves what the cue sets', () => {
    const only = withoutCarried(look(2) ?? []);
    // B is entirely carried and drops out; C (not in cue 2) is released and stays.
    expect(only.map((g) => [g.fixtureId, g.state])).toEqual([
      [a.id, 'recorded'],
      [c.id, 'released'],
    ]);
    expect(only[0]?.rows.map((r) => r.key)).toEqual(['Dimmer']);
    // Cue 4 sets only C; A and B are entirely carried and drop out.
    expect(withoutCarried(look(4) ?? []).map((g) => g.fixtureId)).toEqual([c.id]);
    // The first cue is unchanged.
    expect(withoutCarried(look(1) ?? [])).toEqual(look(1));
  });

  it('keeps a released fixture when carried values are hidden', () => {
    const released = makeCuelist(1, 'R', (id) => [
      makeCue(id, '1', { values: { [a.id]: { Dimmer: raw(1) } } }),
      makeCue(id, '2', { mode: 'blocked', values: { [b.id]: { Dimmer: raw(1) } } }),
    ]);
    const second = buildCueLook(released, released.cues[1]?.id ?? '', [a, b], [profile]) ?? [];
    expect(withoutCarried(second).map((g) => [g.fixtureId, g.state])).toEqual([
      [a.id, 'released'],
      [b.id, 'recorded'],
    ]);
  });

  it('resolves a cue once per cuelist revision', () => {
    const first = buildCueLook(list, cueId(3), [a, b, c], [profile]);
    const second = buildCueLook(list, cueId(3), [a, b, c], [profile]);
    // The same revision shares the resolved cue, so the rows are equal by value.
    expect(second).toEqual(first);
    // An edited cue is a new revision and resolves again.
    const edited = {
      ...list,
      cues: list.cues.map((cue, i) =>
        i === 1 ? { ...cue, values: { [a.id]: { Dimmer: raw(0.1) } } } : cue,
      ),
    };
    const after = buildCueLook(edited, edited.cues[2]?.id ?? '', [a, b, c], [profile]);
    expect(rows(after, a)[0]).toEqual(['Dimmer', 'tracked', '2', 0.1]);
  });
});

describe('carried values on a long cuelist', () => {
  it('resolves the last of 300 cues with 100 fixtures within a generous time budget', () => {
    const profile = makeProfile();
    const fixtures = Array.from({ length: 100 }, (_, i) =>
      makeFixture(profile, { number: i + 1, name: `F${i + 1}`, modeIndex: 1 }),
    );
    const list = makeCuelist(1, 'Long', (id) =>
      Array.from({ length: 300 }, (_, i) => {
        // Cue 1 sets every fixture; every later cue is a tracking cue that changes 10 fixtures.
        const values: Record<string, Record<string, ReturnType<typeof raw>>> = {};
        const touched = i === 0 ? fixtures : fixtures.slice((i * 7) % 90, ((i * 7) % 90) + 10);
        for (const f of touched) {
          values[f.id] = {
            Dimmer: raw((i % 10) / 10),
            ColorAdd_R: raw(0.5),
            ColorAdd_G: raw(0.25),
          };
        }
        return makeCue(id, String(i + 1), { mode: i === 0 ? 'blocked' : 'tracking', values });
      }),
    );
    const lastId = list.cues[299]?.id ?? '';
    const start = performance.now();
    const look = buildCueLook(list, lastId, fixtures, [profile]) ?? [];
    const first = performance.now() - start;
    expect(look).toHaveLength(100);
    expect(carriedCount(look)).toBeGreaterThan(200);
    // Cached for the revision: asking again is much cheaper than resolving.
    const again = performance.now();
    buildCueLook(list, lastId, fixtures, [profile]);
    const second = performance.now() - again;
    expect(first).toBeLessThan(750);
    expect(second).toBeLessThan(first);
    // Hiding the carried values is a cheap filter of the same look.
    const filter = performance.now();
    const own = withoutCarried(look);
    expect(performance.now() - filter).toBeLessThan(100);
    expect(own.length).toBeLessThanOrEqual(10);
  });
});
