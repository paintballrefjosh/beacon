import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  COMMAND_NAME_PATTERN,
  PERMISSIONS,
  commandDescriptorSchema,
  cuelistJump,
  describeCommand,
  getCommandDefinition,
  inputJsonSchema,
  newId,
  outputJsonSchema,
  outputSetChannelTest,
  tempoSet,
} from '../src/index.js';
import type { CueId, CuelistId } from '../src/index.js';

const REQUIRED = [
  'system.ping',
  'show.create',
  'show.open',
  'show.rename',
  'show.duplicate',
  'show.delete',
  'venue.create',
  'venue.rename',
  'venue.delete',
  'snapshot.create',
  'undo',
  'redo',
  'show.lock',
  'show.unlock',
  'output.setChannelTest',
  'cuelist.go',
  'cuelist.back',
  'cuelist.pause',
  'cuelist.jump',
  'cuelist.release',
  'cuelist.releaseAll',
  'cuelist.setMaster',
  'master.grand.set',
  'master.blackout.toggle',
  'tempo.tap',
  'tempo.set',
];

describe('ALL_COMMAND_DEFINITIONS', () => {
  const names = ALL_COMMAND_DEFINITIONS.map((d) => d.name);

  it('contains every required command', () => {
    for (const name of REQUIRED) expect(names, name).toContain(name);
  });

  it('has unique, well-formed names', () => {
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(COMMAND_NAME_PATTERN);
    // Only undo/redo are bare; everything else is namespaced.
    expect(names.filter((n) => !n.includes('.')).sort()).toEqual(['redo', 'undo']);
  });

  it('has titles, descriptions and valid permissions', () => {
    for (const def of ALL_COMMAND_DEFINITIONS) {
      expect(def.title.length, def.name).toBeGreaterThan(0);
      expect(def.description.length, def.name).toBeGreaterThan(10);
      expect(PERMISSIONS, def.name).toContain(def.permission);
    }
  });

  it('playback commands need playback.run, are live and not undoable', () => {
    const playback = ALL_COMMAND_DEFINITIONS.filter((d) => d.category === 'playback');
    expect(playback.length).toBe(15); // + playback.restoreHouseLook, timecode.internal.*
    for (const def of playback) {
      expect(def.permission, def.name).toBe('playback.run');
      expect(def.liveOutput, def.name).toBe(true);
      expect(def.undoable, def.name).toBe(false);
    }
  });

  it('can be looked up by name', () => {
    expect(getCommandDefinition('cuelist.go')?.name).toBe('cuelist.go');
    expect(getCommandDefinition('nope')).toBeUndefined();
  });

  it('every definition has a JSON Schema for input and output', () => {
    for (const def of ALL_COMMAND_DEFINITIONS) {
      const input = inputJsonSchema(def);
      const output = outputJsonSchema(def);
      expect(input.type, `${def.name} input`).toBe('object');
      expect(typeof output, `${def.name} output`).toBe('object');
      expect(Object.keys(output).length, `${def.name} output`).toBeGreaterThan(0);
      // Must be serialisable.
      expect(() => JSON.stringify([input, output]), def.name).not.toThrow();
    }
  });

  it('descriptors validate against their schema', () => {
    for (const def of ALL_COMMAND_DEFINITIONS) {
      expect(commandDescriptorSchema.safeParse(describeCommand(def)).success, def.name).toBe(true);
    }
  });
});

describe('specific definitions', () => {
  it('output.setChannelTest is an admin-only live debug command', () => {
    expect(outputSetChannelTest.permission).toBe('output.configure');
    expect(outputSetChannelTest.liveOutput).toBe(true);
    const ok = outputSetChannelTest.input.safeParse({ universe: 1, channel: 1, value: 255 });
    expect(ok.success).toBe(true);
    expect(
      outputSetChannelTest.input.safeParse({ universe: 1, channel: 513, value: 0 }).success,
    ).toBe(false);
    expect(
      outputSetChannelTest.input.safeParse({ universe: 1, channel: 1, value: 256 }).success,
    ).toBe(false);
    expect(
      outputSetChannelTest.input.safeParse({ universe: 1, channel: 1, value: null }).success,
    ).toBe(true);
  });

  it('cuelist.jump requires exactly one of cueId / cueNumber', () => {
    const cuelistId = newId<CuelistId>();
    const cueId = newId<CueId>();
    expect(cuelistJump.input.safeParse({ cuelistId, cueId }).success).toBe(true);
    expect(cuelistJump.input.safeParse({ cuelistId, cueNumber: '1.5' }).success).toBe(true);
    expect(cuelistJump.input.safeParse({ cuelistId }).success).toBe(false);
    expect(cuelistJump.input.safeParse({ cuelistId, cueId, cueNumber: '1' }).success).toBe(false);
    expect(cuelistJump.input.safeParse({ cuelistId, cueNumber: '1.234' }).success).toBe(false);
  });

  it('tempo.set bounds BPM', () => {
    expect(tempoSet.input.safeParse({ bpm: 120 }).success).toBe(true);
    expect(tempoSet.input.safeParse({ bpm: 5 }).success).toBe(false);
    expect(tempoSet.input.safeParse({ bpm: 1000 }).success).toBe(false);
  });
});
