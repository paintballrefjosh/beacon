import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  cueRecord,
  fixturePark,
  parseTopic,
  playbackStateSchema,
  presetRecordFromProgrammer,
  programmerBufferSchema,
  programmerSetAttribute,
  selectionSet,
  statePreviewSchema,
  fixtureStateEventSchema,
  EVENT_DATA_SCHEMAS,
} from '../src/index.js';

const byName = new Map<string, (typeof ALL_COMMAND_DEFINITIONS)[number]>(
  ALL_COMMAND_DEFINITIONS.map((d) => [d.name, d]),
);
const UUID = '01a1ec2e-9b93-74c4-a4e2-d5f683e26927';

describe('programmer command definitions', () => {
  it('are program.edit commands that are not undoable and touch live output', () => {
    const names = [
      'selection.set',
      'selection.add',
      'selection.clear',
      'selection.next',
      'selection.prev',
      'programmer.setAttribute',
      'programmer.setIntensity',
      'programmer.setColor',
      'programmer.applyPreset',
      'programmer.highlight',
      'programmer.clear',
      'programmer.setMode',
      'programmer.setTarget',
    ];
    for (const name of names) {
      const def = byName.get(name);
      expect(def, name).toBeDefined();
      expect(def?.permission, name).toBe('program.edit');
      expect(def?.undoable, name).toBe(false);
      expect(def?.liveOutput, name).toBe(true);
    }
  });

  it('recording commands are undoable program.edit show edits', () => {
    for (const name of [
      'cue.record',
      'cue.insert',
      'cue.updateFromProgrammer',
      'preset.recordFromProgrammer',
      'programmer.commitBlind',
    ]) {
      const def = byName.get(name);
      expect(def?.category, name).toBe('recording');
      expect(def?.permission, name).toBe('program.edit');
      expect(def?.undoable, name).toBe(true);
      expect(def?.showEdit, name).toBe(true);
    }
  });

  it('parking needs patch.edit and is not undoable', () => {
    expect(fixturePark.permission).toBe('patch.edit');
    expect(fixturePark.undoable).toBe(false);
    expect(byName.get('fixture.unpark')?.permission).toBe('patch.edit');
  });

  it('validates inputs', () => {
    expect(selectionSet.input.safeParse({}).success).toBe(false);
    expect(selectionSet.input.safeParse({ fixtureIds: [] }).success).toBe(true);
    expect(selectionSet.input.safeParse({ groupIds: [UUID] }).success).toBe(true);
    const relative = programmerSetAttribute.input.safeParse({
      attribute: 'Dimmer',
      value: { kind: 'relative', delta: -0.2 },
    });
    expect(relative.success).toBe(true);
    expect(
      programmerSetAttribute.input.safeParse({
        attribute: 'Dimmer',
        value: { kind: 'relative', delta: 2 },
      }).success,
    ).toBe(false);
    const record = cueRecord.input.parse({ cuelistId: UUID });
    expect(record).toMatchObject({ mode: 'merge', recordAs: 'reference' });
    expect(presetRecordFromProgrammer.input.parse({ category: 'Color' })).toMatchObject({
      merge: false,
      global: false,
    });
  });
});

describe('state wire schemas', () => {
  it('accepts the programmer buffer, playback state and fixture state events', () => {
    expect(
      programmerBufferSchema.safeParse({
        selection: [UUID],
        stepping: { index: 0, total: 3 },
        values: { [UUID]: { Dimmer: { kind: 'raw', value: 1 } } },
        mode: 'blind',
        target: { kind: 'preset', presetId: UUID },
        highlight: false,
      }).success,
    ).toBe(true);
    expect(
      playbackStateSchema.safeParse({
        programVersion: 1,
        grandMaster: 1,
        blackout: false,
        tempo: { bpm: 120, beatPhase: 0.25 },
        cuelists: [],
      }).success,
    ).toBe(true);
    expect(
      fixtureStateEventSchema.safeParse({
        programVersion: 2,
        full: false,
        fixtures: [{ fixtureId: UUID, intensity: 1, color: { r: 1, g: 1, b: 1 } }],
      }).success,
    ).toBe(true);
    expect(statePreviewSchema.shape.merged.safeParse('live').success).toBe(true);
    expect(statePreviewSchema.shape.merged.safeParse('maybe').success).toBe(false);
  });

  it('knows the new topics', () => {
    expect(parseTopic('programmer')).toEqual({ kind: 'programmer' });
    expect(parseTopic('cue.events')).toEqual({ kind: 'cue.events' });
    expect(parseTopic('state:fixtures')).toEqual({ kind: 'state:fixtures' });
    expect(Object.keys(EVENT_DATA_SCHEMAS)).toEqual(
      expect.arrayContaining(['programmer', 'state:fixtures', 'cue.events', 'playback']),
    );
  });
});
