import type { CueId, CueRecord, CuelistId, EffectId, FixtureId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  NO_STAGED_CONTENTS,
  contentsConflicts,
  stageEffects,
  stageValues,
  stagedContentsInput,
  withStagedContents,
  withoutSaved,
} from '../src/lib/cue-staged.js';
import { makeCue } from './program-helpers.js';

const fixture = 'f1' as FixtureId;
const raw = (value: number) => ({ kind: 'raw' as const, value });
const cueWith = (fields: Partial<CueRecord>): CueRecord => ({
  ...makeCue('list' as CuelistId, '1', fields),
  id: 'cue' as CueId,
});

describe('staged cue contents', () => {
  it('holds only differences: back to the saved value is nothing to save', () => {
    const saved = cueWith({ values: { [fixture]: { Dimmer: raw(1) } } });
    const edited = stageValues(saved, NO_STAGED_CONTENTS, {
      set: { [fixture]: { Dimmer: raw(0.5) } },
    });
    expect(withStagedContents(saved, edited).values[fixture]).toEqual({ Dimmer: raw(0.5) });
    const back = stageValues(saved, edited, { set: { [fixture]: { Dimmer: raw(1) } } });
    expect(back.values.size).toBe(0);
    expect(stagedContentsInput(saved, back)).toEqual({});
    expect(withStagedContents(saved, back)).toBe(saved);
  });

  it('removing a fixture leaves a value somebody adds to it later', () => {
    const saved = cueWith({ values: { [fixture]: { Dimmer: raw(1) } } });
    const staged = stageValues(saved, NO_STAGED_CONTENTS, { remove: [{ fixtureId: fixture }] });
    const later = cueWith({ values: { [fixture]: { Dimmer: raw(1), ColorAdd_R: raw(1) } } });
    expect(stagedContentsInput(later, staged)).toEqual({
      valuesPatch: { remove: [{ fixtureId: fixture, attribute: 'Dimmer' }] },
    });
    expect(contentsConflicts(later, staged)).toBe(0);
    expect(withStagedContents(later, staged).values[fixture]).toEqual({ ColorAdd_R: raw(1) });
  });

  it('counts a conflict only when somebody else changed it to something else', () => {
    const saved = cueWith({ values: { [fixture]: { Dimmer: raw(1) } } });
    const staged = stageValues(saved, NO_STAGED_CONTENTS, {
      set: { [fixture]: { Dimmer: raw(0.5) } },
    });
    const theirs = (value: number) => cueWith({ values: { [fixture]: { Dimmer: raw(value) } } });
    expect(contentsConflicts(theirs(0.2), staged)).toBe(1);
    expect(contentsConflicts(theirs(0.5), staged)).toBe(0);
  });

  it('stops and resumes inherited effects by id', () => {
    const [a, b] = ['a', 'b'] as unknown as [EffectId, EffectId];
    const saved = cueWith({ mode: 'tracking', stopEffects: [a] });
    const staged = stageEffects(saved, NO_STAGED_CONTENTS, { stopEffects: [b] });
    expect(stagedContentsInput(saved, staged)).toEqual({
      stopEffectsPatch: { add: [b], remove: [a] },
    });
    expect(withStagedContents(saved, staged).stopEffects).toEqual([b]);
    const undone = stageEffects(saved, staged, { stopEffects: [a] });
    expect(undone.stops.size).toBe(0);
  });

  it('keeps what was touched again while a save was on its way', () => {
    const saved = cueWith({});
    const sent = stageValues(saved, NO_STAGED_CONTENTS, {
      set: { [fixture]: { Dimmer: raw(0.5), ColorAdd_R: raw(1) } },
    });
    const since = stageValues(saved, sent, { set: { [fixture]: { Dimmer: raw(0.7) } } });
    const left = withoutSaved(since, sent);
    expect([...left.values.values()].map((v) => v.attribute)).toEqual(['Dimmer']);
  });
});
