import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  cueCreate,
  cueUpdate,
  cuelistSchema,
  groupCreate,
  groupRecord,
  hasPermission,
  hundredthsToCueNumber,
  isBlockedByShowLock,
  lowestFreeNumber,
  newId,
  patchKeyedValues,
  presetDelete,
  presetRecord,
  sequenceCueNumbers,
  snapshotRestore,
  suggestCueNumber,
  venueSchema,
  cueRecordSchema,
} from '../src/index.js';
import type { AttributeValues, CuelistId, CueId, VenueId } from '../src/index.js';
import { actorWith, makeActor } from './helpers.js';

const PROGRAM_COMMANDS = [
  'group.create',
  'group.update',
  'group.delete',
  'group.record',
  'preset.record',
  'preset.update',
  'preset.delete',
  'cuelist.create',
  'cuelist.update',
  'cuelist.delete',
  'cuelist.duplicate',
  'cue.create',
  'cue.paste',
  'cue.update',
  'cue.setValues',
  'cue.delete',
  'cue.move',
  'cue.setMode',
  'cue.setTiming',
  'cue.renumber',
];

describe('programming command definitions', () => {
  const byName = new Map<string, (typeof ALL_COMMAND_DEFINITIONS)[number]>(
    ALL_COMMAND_DEFINITIONS.map((d) => [d.name, d]),
  );

  it.each(PROGRAM_COMMANDS)('%s is an undoable program.edit data command', (name) => {
    const def = byName.get(name);
    expect(def, name).toBeDefined();
    expect(def?.permission).toBe('program.edit');
    expect(def?.undoable).toBe(true);
    expect(def?.showEdit).toBe(true);
    expect(def?.liveOutput).toBe(false);
  });

  it('registers the recording commands as program.edit commands', () => {
    for (const name of ['cue.record', 'cue.insert', 'cue.updateFromProgrammer']) {
      expect(byName.get(name)?.permission, name).toBe('program.edit');
    }
  });

  it('Programmers and Admins can use them, Operators cannot', () => {
    const operator = makeActor({ role: 'operator' });
    const programmer = makeActor({ role: 'programmer' });
    const admin = makeActor({ role: 'admin' });
    expect(hasPermission(operator, 'program.edit')).toBe(false);
    expect(hasPermission(programmer, 'program.edit')).toBe(true);
    expect(hasPermission(admin, 'program.edit')).toBe(true);
  });

  it('Show Lock blocks them for API actors but not for the UI', () => {
    const def = byName.get('cue.update');
    if (!def) throw new Error('missing');
    expect(isBlockedByShowLock(def, actorWith(['program.edit'], 'api'), true)).toBe(true);
    expect(isBlockedByShowLock(def, actorWith(['program.edit'], 'mcp'), true)).toBe(true);
    expect(isBlockedByShowLock(def, makeActor({ via: 'ui' }), true)).toBe(false);
  });

  it('snapshot.restore is an admin-level, non-undoable show edit', () => {
    expect(snapshotRestore.permission).toBe('show.manage');
    expect(snapshotRestore.undoable).toBe(false);
    expect(snapshotRestore.showEdit).toBe(true);
    expect(hasPermission(makeActor({ role: 'programmer' }), 'show.manage')).toBe(false);
  });
});

describe('input schemas', () => {
  it('group.create rejects duplicate fixture ids and bad colours', () => {
    const id = newId();
    expect(groupCreate.input.safeParse({ fixtureIds: [id, id] }).success).toBe(false);
    expect(groupCreate.input.safeParse({ color: 'red' }).success).toBe(false);
    expect(groupCreate.input.safeParse({ name: 'Front', color: '#ff0000' }).success).toBe(true);
  });

  it('group.record needs at least one fixture and not both groupId and number', () => {
    expect(groupRecord.input.safeParse({ fixtureIds: [] }).success).toBe(false);
    expect(
      groupRecord.input.safeParse({ fixtureIds: [newId()], groupId: newId(), number: 3 }).success,
    ).toBe(false);
  });

  it('preset.record defaults to replacing values', () => {
    const parsed = presetRecord.input.parse({ category: 'Color' });
    expect(parsed.merge).toBe(false);
    expect(parsed.values).toEqual({});
  });

  it('preset.delete defaults to plain mode', () => {
    expect(presetDelete.input.parse({ presetId: newId() }).mode).toBe('plain');
    expect(presetDelete.input.safeParse({ presetId: newId(), mode: 'nope' }).success).toBe(false);
  });

  it('cue.create validates numbers and placement', () => {
    const cuelistId = newId<CuelistId>();
    expect(cueCreate.input.safeParse({ cuelistId, number: '1.234' }).success).toBe(false);
    expect(cueCreate.input.safeParse({ cuelistId, number: '1', atStart: true }).success).toBe(
      false,
    );
    expect(
      cueCreate.input.safeParse({ cuelistId, number: '1', afterCueId: newId<CueId>() }).success,
    ).toBe(false);
    const ok = cueCreate.input.parse({ cuelistId });
    expect(ok.mode).toBe('blocked');
    expect(ok.markEnabled).toBe(true);
    expect(ok.trigger).toEqual({ kind: 'go' });
  });

  it('cue.update does not apply defaults to a timing patch', () => {
    const parsed = cueUpdate.input.parse({ cueId: newId(), timing: { fadeSec: 5 } });
    expect(parsed.timing).toEqual({ fadeSec: 5 });
  });

  it('cue.update rejects values together with valuesPatch', () => {
    expect(
      cueUpdate.input.safeParse({ cueId: newId(), values: {}, valuesPatch: { set: {} } }).success,
    ).toBe(false);
  });
});

describe('suggestCueNumber', () => {
  it('appends the next whole number', () => {
    expect(suggestCueNumber([])).toBe('1');
    expect(suggestCueNumber(['1', '2', '3'])).toBe('4');
    expect(suggestCueNumber(['5.5'])).toBe('6');
    expect(suggestCueNumber(['10', '2'])).toBe('11');
  });

  it('inserts between neighbours with one decimal, then two', () => {
    expect(suggestCueNumber(['5', '6'], '5')).toBe('5.5');
    expect(suggestCueNumber(['5', '5.5', '6'], '5')).toBe('5.2');
    expect(suggestCueNumber(['5', '5.1', '5.2'], '5.1')).toBe('5.15');
    expect(suggestCueNumber(['5', '5.1', '5.11'], '5.1')).toBeNull();
  });

  it('inserting after the last cue gives the next whole number', () => {
    expect(suggestCueNumber(['1', '2'], '2')).toBe('3');
    expect(suggestCueNumber(['1', '2.5'], '2.5')).toBe('3');
  });

  it('inserting before the first cue goes below it', () => {
    expect(suggestCueNumber(['1', '2'], null)).toBe('0.5');
    expect(suggestCueNumber(['0.1'], null)).toBe('0.05');
    expect(suggestCueNumber(['0.01'], null)).toBeNull();
  });

  it('never returns an existing number', () => {
    const existing = ['1', '1.5', '2'];
    for (const after of [null, '1', '1.5', '2'] as const) {
      const n = suggestCueNumber(existing, after);
      if (n !== null) expect(existing).not.toContain(n);
    }
  });
});

describe('sequenceCueNumbers and helpers', () => {
  it('numbers cues start, start+step, ...', () => {
    expect(sequenceCueNumbers(3, '1', '1')).toEqual(['1', '2', '3']);
    expect(sequenceCueNumbers(3, '10', '10')).toEqual(['10', '20', '30']);
    expect(sequenceCueNumbers(3, '1', '0.5')).toEqual(['1', '1.5', '2']);
    expect(sequenceCueNumbers(0, '1', '1')).toEqual([]);
    expect(sequenceCueNumbers(2, '999999', '1')).toBeNull();
  });

  it('formats hundredths', () => {
    expect(hundredthsToCueNumber(150)).toBe('1.5');
    expect(hundredthsToCueNumber(1025)).toBe('10.25');
    expect(hundredthsToCueNumber(200)).toBe('2');
    expect(hundredthsToCueNumber(5)).toBe('0.05');
  });

  it('finds the lowest free number', () => {
    expect(lowestFreeNumber([])).toBe(1);
    expect(lowestFreeNumber([1, 2, 4])).toBe(3);
    expect(lowestFreeNumber([1000])).toBe(1);
  });
});

describe('patchKeyedValues', () => {
  const raw = (value: number): AttributeValues[string] => ({ kind: 'raw', value });
  const base = { a: { Dimmer: raw(1), Pan: raw(0.5) }, b: { Dimmer: raw(0.2) } };

  it('sets per attribute without touching the rest', () => {
    const next = patchKeyedValues(base, { set: { a: { Dimmer: raw(0) }, c: { Tilt: raw(1) } } });
    expect(next).toEqual({
      a: { Dimmer: raw(0), Pan: raw(0.5) },
      b: { Dimmer: raw(0.2) },
      c: { Tilt: raw(1) },
    });
    expect(base.a.Dimmer).toEqual(raw(1)); // input not mutated
  });

  it('removes a whole entry or one attribute, dropping empty entries', () => {
    const next = patchKeyedValues(base, {
      remove: [{ key: 'a', attribute: 'Pan' }, { key: 'b' }],
    });
    expect(next).toEqual({ a: { Dimmer: raw(1) } });
    expect(patchKeyedValues(base, { remove: [{ key: 'b', attribute: 'Dimmer' }] })).toEqual({
      a: base.a,
    });
  });

  it('applies remove before set', () => {
    const next = patchKeyedValues(base, { remove: [{ key: 'a' }], set: { a: { Tilt: raw(1) } } });
    expect(next['a']).toEqual({ Tilt: raw(1) });
  });
});

describe('cue and cuelist record schemas', () => {
  it('cuelistSchema still validates a cuelist with embedded cues', () => {
    const list = cuelistSchema.parse({ id: newId<CuelistId>(), number: 1, name: 'Main' });
    expect(list.cues).toEqual([]);
  });

  it('a stored cue carries its cuelist id', () => {
    const cue = cueRecordSchema.parse({
      id: newId<CueId>(),
      cuelistId: newId<CuelistId>(),
      number: '1',
    });
    expect(cue.timing.fadeSec).toBe(2);
    expect(cue.cuelistId).toBeTypeOf('string');
  });

  it('the venue house look is named by cuelist and cue number', () => {
    const venue = venueSchema.parse({
      id: newId<VenueId>(),
      name: 'V',
      createdAt: '2026-11-17T00:00:00.000Z',
      updatedAt: '2026-11-17T00:00:00.000Z',
      settings: { createHouseLook: true, houseLook: { cuelistNumber: 1000, cueNumber: '1' } },
    });
    expect(venue.settings.houseLook).toEqual({ cuelistNumber: 1000, cueNumber: '1' });
  });
});
