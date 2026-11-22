import type { CueRecord, FixtureValues } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  ALL_PARTS,
  NO_PARTS,
  buildPaste,
  clipFrom,
  familyOf,
  mergeFamilies,
  planMove,
  planStep,
} from '../src/lib/cue-clipboard.js';
import type { PasteParts } from '../src/lib/cue-clipboard.js';
import { cueClipboard } from '../src/state/cue-clipboard.js';
import { makeCue, makeCuelist } from './program-helpers.js';

const F1 = 'fixture-1' as never;
const F2 = 'fixture-2' as never;

const values = (): FixtureValues => ({
  [F1]: { Dimmer: 0.8, ColorRed: 1, Pan: 0.25, Zoom: 0.5, Reset: 0 },
  [F2]: { Dimmer: 0.4 },
});

const only = (fields: Partial<PasteParts>): PasteParts => ({
  ...NO_PARTS,
  ...fields,
  families: { ...NO_PARTS.families, ...fields.families },
});

function setup() {
  const list = makeCuelist(1, 'Worship', (id) => [
    makeCue(id, '1', {
      name: 'Intro',
      notes: 'Slow',
      mode: 'tracking',
      values: values(),
      timing: { fadeSec: 4, curve: 'ease' },
      trigger: { kind: 'follow', waitSec: 2 },
      markEnabled: false,
      effects: [{ id: 'fx-1', type: 'chase' } as never],
    }),
    makeCue(id, '2', { name: 'Song' }),
    makeCue(id, '3', { name: 'Close' }),
  ]);
  return list;
}

describe('familyOf', () => {
  it('groups attributes into intensity, color, position and beam (control counts as beam)', () => {
    expect(familyOf('Dimmer')).toBe('intensity');
    expect(familyOf('ColorRed')).toBe('color');
    expect(familyOf('CTO')).toBe('color');
    expect(familyOf('Pan')).toBe('position');
    expect(familyOf('Zoom')).toBe('beam');
    expect(familyOf('Gobo1')).toBe('beam');
    expect(familyOf('Reset')).toBe('beam');
  });

  it('reads the attribute of a per-cell key', () => {
    expect(familyOf('ColorRed.3')).toBe('color');
    expect(familyOf('Dimmer.12')).toBe('intensity');
  });
});

describe('mergeFamilies', () => {
  it('replaces only the chosen families on the target', () => {
    const target = {
      [F1]: { Dimmer: 0.1, ColorRed: 0.2, Pan: 0.9 },
      [F2]: { Zoom: 1 },
    } as FixtureValues;
    const merged = mergeFamilies(target, values(), {
      intensity: true,
      color: false,
      position: false,
      beam: false,
    });
    expect(merged).toEqual({
      [F1]: { ColorRed: 0.2, Pan: 0.9, Dimmer: 0.8 },
      [F2]: { Zoom: 1, Dimmer: 0.4 },
    });
  });

  it('removes a family the source does not set (the paste replaces the family)', () => {
    const target = { [F1]: { Dimmer: 0.1, ColorRed: 0.2 } } as FixtureValues;
    const merged = mergeFamilies(
      target,
      { [F1]: { Dimmer: 1 } },
      {
        intensity: false,
        color: true,
        position: false,
        beam: false,
      },
    );
    expect(merged).toEqual({ [F1]: { Dimmer: 0.1 } });
  });
});

describe('buildPaste', () => {
  it('Paste makes new cues with everything, after the given cue, in the same cuelist', () => {
    const list = setup();
    const [one] = list.cues;
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([one as CueRecord]),
      parts: null,
      targets: [],
      afterCueId: list.cues[1]?.id ?? null,
    });
    expect(input).toMatchObject({
      cuelistId: list.id,
      afterCueId: list.cues[1]?.id,
      insert: [
        {
          name: 'Intro',
          notes: 'Slow',
          mode: 'tracking',
          timing: { fadeSec: 4, curve: 'ease' },
          trigger: { kind: 'follow', waitSec: 2 },
          markEnabled: false,
        },
      ],
    });
    const inserted = (input as { insert: { values: unknown; effects: { id: string }[] }[] })
      .insert[0];
    expect(inserted?.values).toEqual(values());
    // The copy of an effect is a new effect.
    expect(inserted?.effects).toHaveLength(1);
    expect(inserted?.effects[0]?.id).not.toBe('fx-1');
  });

  it('has no afterCueId when nothing is selected (the cues go to the end)', () => {
    const list = setup();
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([list.cues[0] as CueRecord]),
      parts: null,
      targets: [],
      afterCueId: null,
    });
    expect(input).not.toHaveProperty('afterCueId');
  });

  it('keeps a link inside its own cuelist and drops it in another', () => {
    const list = setup();
    const other = makeCuelist(2, 'Other', () => []);
    const linked = makeCue(list.id, '4', {
      link: { cueId: list.cues[0]?.id as never },
      stopEffects: { all: true } as never,
    });
    const same = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([linked]),
      parts: null,
      targets: [],
      afterCueId: null,
    }) as { insert: Record<string, unknown>[] };
    expect(same.insert[0]).toHaveProperty('link');
    expect(same.insert[0]).toHaveProperty('stopEffects');
    const across = buildPaste({
      cuelistId: other.id,
      clip: clipFrom([linked]),
      parts: null,
      targets: [],
      afterCueId: null,
    }) as { insert: Record<string, unknown>[] };
    expect(across.insert[0]).not.toHaveProperty('link');
    expect(across.insert[0]).not.toHaveProperty('stopEffects');
  });

  it('Paste Special onto selected cues updates only the chosen parts', () => {
    const list = setup();
    const source = list.cues[0] as CueRecord;
    const target = list.cues[1] as CueRecord;
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([source]),
      parts: only({ fade: true, mode: true }),
      targets: [target],
      afterCueId: null,
    });
    expect(input).toEqual({
      cuelistId: list.id,
      update: [{ cueId: target.id, mode: 'tracking', timing: { fadeSec: 4 } }],
    });
  });

  it('Paste Special of one value family merges it into the target values', () => {
    const list = setup();
    const source = list.cues[0] as CueRecord;
    const target = makeCue(list.id, '9', {
      values: { [F1]: { Dimmer: 0.1, Pan: 0.7 } },
    });
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([source]),
      parts: only({ families: { ...NO_PARTS.families, intensity: true } }),
      targets: [target],
      afterCueId: null,
    }) as { update: { values: FixtureValues }[] };
    expect(input.update[0]?.values).toEqual({
      [F1]: { Pan: 0.7, Dimmer: 0.8 },
      [F2]: { Dimmer: 0.4 },
    });
  });

  it('Paste Special with no selection makes new cues with just the ticked parts', () => {
    const list = setup();
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([list.cues[0] as CueRecord]),
      parts: only({ families: { ...NO_PARTS.families, color: true } }),
      targets: [],
      afterCueId: null,
    }) as { insert: Record<string, unknown>[] };
    expect(input.insert).toEqual([{ values: { [F1]: { ColorRed: 1 } } }]);
  });

  it('maps clipboard cues over several selected cues in turn', () => {
    const list = setup();
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([list.cues[0] as CueRecord]),
      parts: only({ text: true }),
      targets: [list.cues[1] as CueRecord, list.cues[2] as CueRecord],
      afterCueId: null,
    }) as { update: { cueId: string; name: string }[] };
    expect(input.update.map((u) => [u.cueId, u.name])).toEqual([
      [list.cues[1]?.id, 'Intro'],
      [list.cues[2]?.id, 'Intro'],
    ]);
  });

  it('does nothing for an empty clipboard or no ticked part', () => {
    const list = setup();
    expect(
      buildPaste({
        cuelistId: list.id,
        clip: { cues: [] },
        parts: null,
        targets: [],
        afterCueId: null,
      }),
    ).toBeNull();
    expect(
      buildPaste({
        cuelistId: list.id,
        clip: clipFrom([list.cues[0] as CueRecord]),
        parts: NO_PARTS,
        targets: [],
        afterCueId: null,
      }),
    ).toBeNull();
  });

  it('ALL_PARTS carries every part of the cue', () => {
    const list = setup();
    const input = buildPaste({
      cuelistId: list.id,
      clip: clipFrom([list.cues[0] as CueRecord]),
      parts: ALL_PARTS,
      targets: [],
      afterCueId: null,
    }) as { insert: Record<string, unknown>[] };
    expect(Object.keys(input.insert[0] ?? {}).sort()).toEqual(
      ['effects', 'markEnabled', 'mode', 'name', 'notes', 'timing', 'trigger', 'values'].sort(),
    );
  });
});

describe('planMove', () => {
  const cues = [
    { id: 'a', number: '1' },
    { id: 'b', number: '2' },
    { id: 'c', number: '3' },
    { id: 'd', number: '4' },
  ];

  it('numbers a cue between its new neighbours', () => {
    // a dropped after c: between 3 and 4.
    expect(planMove(cues, 'a', 'c', 'after')).toEqual({
      number: '3.5',
      unchanged: false,
      afterNumber: '3',
    });
  });

  it('goes before the first cue with a number below it', () => {
    const plan = planMove(cues, 'c', 'a', 'before');
    expect(plan.afterNumber).toBeNull();
    expect(plan.number).toBe('0.5');
  });

  it('goes after the last cue with the next whole number', () => {
    expect(planMove(cues, 'a', 'd', 'after').number).toBe('5');
  });

  it('is unchanged when dropped where it already is', () => {
    expect(planMove(cues, 'b', 'a', 'after').unchanged).toBe(true);
    expect(planMove(cues, 'b', 'c', 'before').unchanged).toBe(true);
    expect(planMove(cues, 'b', 'b', 'before').unchanged).toBe(true);
  });

  it('has no number when the neighbours leave no room', () => {
    const tight = [
      { id: 'a', number: '1' },
      { id: 'b', number: '5.1' },
      { id: 'c', number: '5.11' },
      { id: 'd', number: '9' },
    ];
    const plan = planMove(tight, 'd', 'b', 'after');
    expect(plan.unchanged).toBe(false);
    expect(plan.number).toBeNull();
  });

  it('steps a cue one place up or down', () => {
    expect(planStep(cues, 'b', -1)).toMatchObject({
      targetId: 'a',
      position: 'before',
      number: '0.5',
    });
    expect(planStep(cues, 'b', 1)).toMatchObject({
      targetId: 'c',
      position: 'after',
      number: '3.5',
    });
    expect(planStep(cues, 'a', -1)).toBeNull();
    expect(planStep(cues, 'd', 1)).toBeNull();
  });
});

describe('cue clipboard store', () => {
  it('belongs to one signed-in user and is gone for another', () => {
    const list = setup();
    cueClipboard.clear();
    cueClipboard.set('user-a', clipFrom([list.cues[0] as CueRecord]));
    expect(cueClipboard.get('user-a')?.cues).toHaveLength(1);
    expect(cueClipboard.get('user-b')).toBeNull();
    cueClipboard.set('user-b', clipFrom([list.cues[1] as CueRecord]));
    expect(cueClipboard.get('user-a')).toBeNull();
    cueClipboard.clear();
    expect(cueClipboard.get('user-b')).toBeNull();
  });
});
