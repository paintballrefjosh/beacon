import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  bindingApplyTemplate,
  bindingCreate,
  bindingDelete,
  bindingDraftSchema,
  bindingSchema,
  bindingUpdate,
  describeCommand,
  commandDescriptorSchema,
  feedbackSourceSchema,
  getCommandDefinition,
  isBlockedByShowLock,
  newId,
  surfaceActorSchema,
  surfaceCancelLearn,
  surfaceCommands,
  surfaceCreate,
  surfaceDelete,
  surfaceLearn,
  surfaceSchema,
  surfaceUpdate,
} from '../src/index.js';
import type { BindingId, SurfaceId } from '../src/index.js';

const surfaceId = newId<SurfaceId>();
const bindingId = newId<BindingId>();

const midiSurface = {
  name: 'APC mini',
  kind: 'midi' as const,
  templateId: 'akai-apc-mini-mk2',
  midi: { inputName: 'APC mini mk2 Control', outputName: 'APC mini mk2 Control' },
  enabled: true,
};

const goBinding = {
  surfaceId,
  input: { kind: 'midi-note' as const, channel: 1, number: 0 },
  command: 'cuelist.go',
  args: { cuelistNumber: 1 },
  behavior: 'trigger' as const,
  feedback: {
    kind: 'midi-note' as const,
    source: { kind: 'cuelist.active' as const, cuelistNumber: 1 },
  },
};

describe('surface schemas', () => {
  it('a surface needs the settings of its kind', () => {
    expect(surfaceSchema.safeParse({ id: surfaceId, ...midiSurface }).success).toBe(true);
    expect(surfaceCreate.input.safeParse(midiSurface).success).toBe(true);
    expect(surfaceCreate.input.safeParse({ ...midiSurface, midi: undefined }).success).toBe(false);
    expect(
      surfaceCreate.input.safeParse({
        name: 'TouchOSC',
        kind: 'osc',
        osc: { listenPort: 8000, feedbackHost: '192.168.1.20', feedbackPort: 9000 },
        enabled: true,
      }).success,
    ).toBe(true);
    expect(
      surfaceCreate.input.safeParse({ name: 'TouchOSC', kind: 'osc', enabled: true }).success,
    ).toBe(false);
    expect(
      surfaceCreate.input.safeParse({
        name: 'x',
        kind: 'osc',
        osc: { listenPort: 70000 },
        enabled: true,
      }).success,
    ).toBe(false);
  });

  it('bindings validate their input kind', () => {
    expect(bindingDraftSchema.safeParse(goBinding).success).toBe(true);
    expect(bindingSchema.safeParse({ id: bindingId, ...goBinding }).success).toBe(true);
    const input = (i: object) => bindingDraftSchema.safeParse({ ...goBinding, input: i }).success;
    expect(input({ kind: 'midi-note' })).toBe(false); // number required
    expect(input({ kind: 'midi-cc', number: 128 })).toBe(false);
    expect(input({ kind: 'midi-note', channel: 17, number: 1 })).toBe(false);
    expect(input({ kind: 'midi-note', channel: 0, number: 1 })).toBe(false);
    expect(input({ kind: 'midi-pitchbend', channel: 3 })).toBe(true);
    expect(input({ kind: 'midi-program', number: 5 })).toBe(true);
    expect(input({ kind: 'osc' })).toBe(false);
    expect(input({ kind: 'osc', address: '/1/fader1' })).toBe(true);
    expect(input({ kind: 'key', address: 'KeyG' })).toBe(true);
    expect(input({ kind: 'dmx', address: 1 })).toBe(false);
  });

  it('feedback sources are a discriminated union; cuelists are referenced by number', () => {
    for (const source of [
      { kind: 'cuelist.active', cuelistNumber: 1 },
      { kind: 'cuelist.running', cuelistNumber: 2 },
      { kind: 'cuelist.master', cuelistNumber: 3 },
      { kind: 'master.grand' },
      { kind: 'master.blackout' },
      { kind: 'tempo.beat' },
    ]) {
      expect(feedbackSourceSchema.safeParse(source).success, source.kind).toBe(true);
    }
    expect(feedbackSourceSchema.safeParse({ kind: 'cuelist.active' }).success).toBe(false);
    expect(
      feedbackSourceSchema.safeParse({ kind: 'cuelist.active', cuelistNumber: 0 }).success,
    ).toBe(false);
    expect(feedbackSourceSchema.safeParse({ kind: 'nope' }).success).toBe(false);
    expect(feedbackSourceSchema.safeParse({ kind: 'programmer.blind' }).success).toBe(false);
    const feedback = (f: object) =>
      bindingDraftSchema.safeParse({ ...goBinding, feedback: f }).success;
    expect(feedback({ kind: 'midi-note', source: { kind: 'master.grand' } })).toBe(true);
    expect(feedback({ kind: 'osc', source: { kind: 'master.grand' } })).toBe(false); // address
    expect(feedback({ kind: 'osc', address: '/x', source: { kind: 'master.grand' } })).toBe(true);
    expect(feedback({ kind: 'midi-pitchbend', channel: 2, source: { kind: 'master.grand' } })).toBe(
      true,
    );
    expect(
      feedback({
        kind: 'midi-note',
        number: 5,
        source: { kind: 'master.grand' },
        on: { value: 21, channel: 7 },
        off: { value: 0 },
      }),
    ).toBe(true);
  });

  it('args are JSON and options are validated', () => {
    expect(
      bindingDraftSchema.safeParse({ ...goBinding, args: { a: [1, { b: null }] } }).success,
    ).toBe(true);
    expect(
      bindingDraftSchema.safeParse({
        ...goBinding,
        behavior: 'fader',
        options: { pickup: true, min: 20, max: 300, levelArg: 'bpm', relativeMode: 'sign-bit' },
      }).success,
    ).toBe(true);
    expect(
      bindingDraftSchema.safeParse({ ...goBinding, options: { relativeMode: 'gray-code' } })
        .success,
    ).toBe(false);
    expect(bindingDraftSchema.safeParse({ ...goBinding, behavior: 'hold' }).success).toBe(false);
    expect(bindingDraftSchema.safeParse({ ...goBinding, command: 'Not A Command' }).success).toBe(
      false,
    );
  });

  it('the surface actor details carry the surface id and name', () => {
    expect(
      surfaceActorSchema.safeParse({
        kind: 'surface',
        id: surfaceId,
        displayName: 'APC mini',
        via: 'surface',
      }).success,
    ).toBe(true);
    expect(
      surfaceActorSchema.safeParse({
        kind: 'user',
        id: surfaceId,
        displayName: 'x',
        via: 'surface',
      }).success,
    ).toBe(false);
  });
});

describe('surface commands', () => {
  const names = [
    'surface.create',
    'surface.update',
    'surface.delete',
    'binding.create',
    'binding.update',
    'binding.delete',
    'binding.applyTemplate',
    'surface.learn',
    'surface.cancelLearn',
  ];

  it('are exported as one list and part of ALL_COMMAND_DEFINITIONS', () => {
    expect(surfaceCommands.map((d) => d.name)).toEqual(names);
    for (const name of names) {
      expect(getCommandDefinition(name), name).toBeDefined();
      expect(ALL_COMMAND_DEFINITIONS.map((d) => d.name)).toContain(name);
    }
  });

  it('need surfaces.configure and are never exempt from Show Lock', () => {
    for (const def of surfaceCommands) {
      expect(def.permission, def.name).toBe('surfaces.configure');
      expect(def.showLockExempt, def.name).toBe(false);
      expect(def.liveOutput, def.name).toBe(false);
      // administration: UI-only while the lock is on
      expect(def.showEdit, def.name).toBe(true);
      expect(def.mcp, def.name).toBe(false);
      expect(isBlockedByShowLock(def, { kind: 'token', via: 'api' }, true), def.name).toBe(true);
      expect(isBlockedByShowLock(def, { kind: 'user', via: 'ui' }, true), def.name).toBe(false);
    }
  });

  it('create, update, delete and applyTemplate are undoable; learning is not', () => {
    for (const def of [
      surfaceCreate,
      surfaceUpdate,
      surfaceDelete,
      bindingCreate,
      bindingUpdate,
      bindingDelete,
      bindingApplyTemplate,
    ]) {
      expect(def.undoable, def.name).toBe(true);
    }
    expect(surfaceLearn.undoable).toBe(false);
    expect(surfaceCancelLearn.undoable).toBe(false);
  });

  it('surface.update changes only the given fields', () => {
    expect(surfaceUpdate.input.safeParse({ surfaceId, enabled: false }).success).toBe(true);
    expect(surfaceUpdate.input.safeParse({ surfaceId, templateId: null }).success).toBe(true);
    expect(surfaceUpdate.input.safeParse({ enabled: false }).success).toBe(false);
  });

  it('binding.update may clear feedback and options', () => {
    expect(
      bindingUpdate.input.safeParse({ bindingId, feedback: null, options: null }).success,
    ).toBe(true);
    expect(bindingUpdate.input.safeParse({ bindingId, behavior: 'toggle' }).success).toBe(true);
    expect(bindingUpdate.input.safeParse({ bindingId, behavior: 'nope' }).success).toBe(false);
  });

  it('binding.applyTemplate defaults to keeping existing bindings', () => {
    const parsed = bindingApplyTemplate.input.parse({
      surfaceId,
      templateId: 'akai-apc-mini-mk2',
      options: { firstCuelist: 5 },
    });
    expect(parsed.replace).toBe(false);
    expect(parsed.presetId).toBeUndefined();
    expect(
      bindingApplyTemplate.input.safeParse({ surfaceId, templateId: 'x', options: { a: 'b' } })
        .success,
    ).toBe(false);
  });

  it('surface.learn arms a target and answers { armed: true }', () => {
    const input = {
      surfaceId,
      target: { command: 'cuelist.go', args: { cuelistNumber: 2 }, behavior: 'trigger' },
    };
    expect(surfaceLearn.input.safeParse(input).success).toBe(true);
    expect(surfaceLearn.input.safeParse({ surfaceId }).success).toBe(false);
    expect(surfaceLearn.output.safeParse({ surfaceId, armed: true }).success).toBe(true);
    expect(surfaceLearn.output.safeParse({ surfaceId, armed: false }).success).toBe(false);
    expect(
      surfaceCancelLearn.output.safeParse({ surfaceId, armed: false, wasArmed: true }).success,
    ).toBe(true);
  });

  it('outputs describe the stored entities', () => {
    expect(surfaceCreate.output.safeParse({ id: surfaceId, ...midiSurface }).success).toBe(true);
    expect(bindingCreate.output.safeParse({ id: bindingId, ...goBinding }).success).toBe(true);
    expect(
      bindingApplyTemplate.output.safeParse({
        surfaceId,
        bindings: [{ id: bindingId, ...goBinding }],
      }).success,
    ).toBe(true);
    expect(
      surfaceDelete.output.safeParse({ surfaceId, deleted: true, deletedBindings: 3 }).success,
    ).toBe(true);
  });

  it('have public descriptors and JSON Schemas', () => {
    for (const def of surfaceCommands) {
      const descriptor = describeCommand(def);
      expect(commandDescriptorSchema.safeParse(descriptor).success, def.name).toBe(true);
      expect(descriptor.permission).toBe('surfaces.configure');
    }
  });
});
