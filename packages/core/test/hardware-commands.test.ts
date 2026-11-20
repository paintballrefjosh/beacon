import { describe, expect, it } from 'vitest';
import {
  ALL_COMMAND_DEFINITIONS,
  inputDraftSchema,
  inputSourceSchema,
  inputTriggerSchema,
  outputConfigSchema,
  rdmEventSchema,
} from '../src/index.js';

describe('input source schemas', () => {
  const draft = { name: 'Console', kind: 'sacn', universes: [1, 2] };

  it('fills defaults and keeps unknown fields out', () => {
    const parsed = inputDraftSchema.parse(draft);
    expect(parsed).toMatchObject({
      enabled: true,
      mapTo: 1,
      mode: 'htp',
      applyMasters: 'none',
      timeoutSec: 5,
      triggers: [],
    });
  });

  it('checks the cross-field rules', () => {
    const bad = (extra: object) => inputDraftSchema.safeParse({ ...draft, ...extra }).success;
    expect(bad({})).toBe(true);
    expect(bad({ universes: [1, 1] })).toBe(false);
    expect(bad({ universes: [] })).toBe(false);
    expect(bad({ kind: 'artnet', universes: [40000] })).toBe(false);
    expect(bad({ mapTo: 63999 })).toBe(false); // second universe would be 64000
    expect(bad({ kind: 'enttec', universes: [1] })).toBe(false); // names no output
    expect(bad({ kind: 'enttec', universes: [1], outputId: 'enttec-1' })).toBe(true);
    expect(bad({ kind: 'enttec', universes: [1, 2], outputId: 'enttec-1' })).toBe(false);
    expect(bad({ outputId: 'x' })).toBe(false);
    expect(bad({ priority: 201 })).toBe(false);
    expect(bad({ timeoutSec: 0.1 })).toBe(false);
    expect(
      bad({ triggers: [{ universe: 9, channel: 1, threshold: 100, command: 'cuelist.go' }] }),
    ).toBe(false);
  });

  it('validates triggers', () => {
    const trigger = (extra: object) =>
      inputTriggerSchema.safeParse({
        universe: 1,
        channel: 1,
        threshold: 128,
        command: 'cuelist.go',
        ...extra,
      });
    const ok = trigger({});
    expect(ok.success).toBe(true);
    expect(ok.data).toMatchObject({ direction: 'up', args: {} });
    expect(ok.data?.id).toEqual(expect.any(String));
    expect(trigger({ threshold: 0 }).success).toBe(false);
    expect(trigger({ direction: 'down', threshold: 0 }).success).toBe(true);
    expect(trigger({ direction: 'down', threshold: 255 }).success).toBe(false);
    expect(trigger({ channel: 513 }).success).toBe(false);
  });

  it('stored sources need an id', () => {
    expect(inputSourceSchema.safeParse(draft).success).toBe(false);
    expect(inputSourceSchema.safeParse({ ...draft, id: 'in-1' }).success).toBe(true);
  });
});

describe('Enttec output configuration', () => {
  const parse = (output: object) =>
    outputConfigSchema.safeParse({ universes: [{ universe: 1, outputs: [output] }] });

  it('accepts the USB DMX fields and rejects out-of-range timing', () => {
    expect(
      parse({ protocol: 'enttec', serialNumber: 'EN1', breakUs: 120, mabUs: 16, rateHz: 30 })
        .success,
    ).toBe(true);
    expect(parse({ protocol: 'enttec', devicePath: '/dev/ttyUSB0' }).success).toBe(true);
    expect(parse({ protocol: 'enttec', breakUs: 50 }).success).toBe(false);
    expect(parse({ protocol: 'enttec', mabUs: 5 }).success).toBe(false);
    expect(parse({ protocol: 'enttec', rateHz: 41 }).success).toBe(false);
  });
});

describe('RDM commands', () => {
  const rdm = ALL_COMMAND_DEFINITIONS.filter((def) => def.name.startsWith('rdm.'));

  it('are the seven the API documents, on patch.edit, Show-Lock-blocked', () => {
    expect(rdm.map((d) => d.name).sort()).toEqual([
      'rdm.discover',
      'rdm.identify',
      'rdm.patch',
      'rdm.refresh',
      'rdm.setAddress',
      'rdm.setLabel',
      'rdm.setPersonality',
    ]);
    for (const def of rdm) {
      expect(def.permission, def.name).toBe('patch.edit');
      expect(def.showEdit || def.liveOutput, def.name).toBe(true);
    }
  });

  it('validates input and events', () => {
    const def = (name: string) => rdm.find((d) => d.name === name)!;
    expect(
      def('rdm.setAddress').input.safeParse({ lineId: 'a', uid: '7ff0:00000001', address: 513 })
        .success,
    ).toBe(false);
    expect(
      def('rdm.setAddress').input.safeParse({ lineId: 'a', uid: '7ff0:00000001', address: 512 })
        .success,
    ).toBe(true);
    expect(
      def('rdm.patch').input.safeParse({ lineId: 'a', uids: [], mode: 'create' }).success,
    ).toBe(false);
    expect(
      def('rdm.patch').input.safeParse({ lineId: 'a', uids: ['7ff0:00000001'], mode: 'nope' })
        .success,
    ).toBe(false);
    expect(
      rdmEventSchema.safeParse({ type: 'progress', lineId: 'a', found: 1, done: false }).success,
    ).toBe(true);
    expect(rdmEventSchema.safeParse({ type: 'lost', lineId: 'a', uid: 'bad' }).success).toBe(false);
  });
});
