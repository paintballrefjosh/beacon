import { cueSchema, newId } from '@beacon/core';
import type { Cue, CueId, FixtureId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { diffCues, sameValue } from '../src/lib/review-diff.js';

const fixtureA = newId<FixtureId>();
const fixtureB = newId<FixtureId>();
const raw = (value: number) => ({ kind: 'raw' as const, value });

function cue(fields: Partial<Cue> = {}): Cue {
  return cueSchema.parse({ id: newId<CueId>(), number: '5', ...fields });
}

describe('diffCues', () => {
  it('lists every value of a new cue as added', () => {
    const current = cue({
      values: {
        [fixtureA]: { Dimmer: raw(1), ColorAdd_R: raw(0.5) },
        [fixtureB]: { Dimmer: raw(0) },
      },
    });
    const diff = diffCues(null, current);
    expect(diff.isNew).toBe(true);
    expect(diff.fields).toEqual([]);
    expect(diff.values).toHaveLength(3);
    expect(diff.values.every((v) => v.kind === 'added' && v.before === null)).toBe(true);
  });

  it('shows before and after per fixture attribute for a changed cue', () => {
    const previous = cue({
      values: {
        [fixtureA]: { Dimmer: raw(0.2), ColorAdd_R: raw(1) },
        [fixtureB]: { Dimmer: raw(1) },
      },
    });
    const current = cue({
      id: previous.id,
      values: {
        [fixtureA]: { Dimmer: raw(0.8), ColorAdd_R: raw(1), ColorAdd_G: raw(0.3) },
        [fixtureB]: {},
      },
    });
    const diff = diffCues(previous, current);
    expect(diff.isNew).toBe(false);
    const byKey = new Map(diff.values.map((v) => [`${v.fixtureId}:${v.key}`, v]));
    expect(byKey.get(`${fixtureA}:Dimmer`)).toMatchObject({
      kind: 'changed',
      before: raw(0.2),
      after: raw(0.8),
    });
    expect(byKey.get(`${fixtureA}:ColorAdd_G`)).toMatchObject({ kind: 'added', before: null });
    expect(byKey.get(`${fixtureB}:Dimmer`)).toMatchObject({ kind: 'removed', after: null });
    // An untouched value is not part of the diff.
    expect(byKey.has(`${fixtureA}:ColorAdd_R`)).toBe(false);
  });

  it('reports changed settings: name, timing, mode, trigger', () => {
    const previous = cue({ name: 'Verse', mode: 'blocked' });
    const current = cue({
      id: previous.id,
      name: 'Verse 2',
      mode: 'tracking',
      timing: { fadeInSec: 5, fadeOutSec: 2, delayInSec: 0, delayOutSec: 0 },
      trigger: { kind: 'follow', waitSec: 3 },
    });
    const fields = Object.fromEntries(diffCues(previous, current).fields.map((f) => [f.field, f]));
    expect(fields['name']).toEqual({ field: 'name', before: 'Verse', after: 'Verse 2' });
    expect(fields['mode']).toEqual({ field: 'mode', before: 'blocked', after: 'tracking' });
    expect(fields['fadeIn']).toEqual({ field: 'fadeIn', before: '2', after: '5' });
    expect(fields['trigger']).toEqual({ field: 'trigger', before: 'go', after: 'follow 3' });
    expect(fields['fadeOut']).toBeUndefined();
  });

  it('is empty when nothing differs', () => {
    const same = cue({ values: { [fixtureA]: { Dimmer: raw(1) } } });
    expect(diffCues(same, { ...same })).toEqual({ isNew: false, values: [], fields: [] });
  });
});

describe('sameValue', () => {
  it('compares by content, ignoring key order', () => {
    expect(sameValue(raw(1), raw(1))).toBe(true);
    expect(sameValue(raw(1), raw(0.5))).toBe(false);
    expect(sameValue(null, null)).toBe(true);
    expect(sameValue(raw(1), null)).toBe(false);
    expect(
      sameValue(
        { kind: 'capability', id: 'a', value: 0.5 },
        { value: 0.5, id: 'a', kind: 'capability' },
      ),
    ).toBe(true);
  });
});
