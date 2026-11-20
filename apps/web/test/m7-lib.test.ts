import { getCommandDefinition } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { i18next } from '../src/i18n/index.js';
import { upsertDevice } from '../src/api/rdm.js';
import { parseSurfaceEvent } from '../src/api/surfaces-contract.js';
import { checkAddress, deviceEnd, overlappingUids, planPatch } from '../src/lib/rdm.js';
import { SurfaceActivity } from '../src/lib/surface-activity.js';
import {
  argFields,
  bindableCommands,
  buildFriendlyTarget,
  composeArgs,
  controlKey,
  describeAction,
  eventLevel,
  formatNumberRange,
  friendlyFromTarget,
  FRIENDLY_TARGETS,
} from '../src/lib/surfaces.js';
import { makeDevice } from './m7-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const t = i18next.t.bind(i18next);

describe('surface helpers', () => {
  it('describes actions in plain language', () => {
    expect(describeAction(t, 'cuelist.go', { cuelistNumber: 2 })).toBe('GO on cuelist 2');
    expect(describeAction(t, 'cuelist.jump', { cuelistNumber: 1, cueNumber: '5' })).toBe(
      'Jump cuelist 1 to cue 5',
    );
    expect(describeAction(t, 'master.blackout.toggle', {})).toBe('Blackout');
    expect(describeAction(t, 'tempo.tap', {})).toBe('Tap tempo');
    // Unknown to the friendly list: the command's own title and its arguments.
    expect(describeAction(t, 'tempo.set', { bpm: 120 })).toBe('Set tempo: bpm 120');
    expect(describeAction(t, 'nope.nothing', {})).toBe('nope.nothing');
  });

  it('builds and recognizes friendly targets', () => {
    const go = FRIENDLY_TARGETS.find((x) => x.id === 'go')!;
    expect(buildFriendlyTarget(go, { cuelistNumber: '3', cueNumber: '' })).toEqual({
      command: 'cuelist.go',
      args: { cuelistNumber: 3 },
      behavior: 'trigger',
    });
    expect(buildFriendlyTarget(go, { cuelistNumber: '0', cueNumber: '' })).toBeNull();
    expect(buildFriendlyTarget(go, { cuelistNumber: 'x', cueNumber: '' })).toBeNull();
    const jump = FRIENDLY_TARGETS.find((x) => x.id === 'jump')!;
    expect(buildFriendlyTarget(jump, { cuelistNumber: '1', cueNumber: ' 2.5 ' })?.args).toEqual({
      cuelistNumber: 1,
      cueNumber: '2.5',
    });
    expect(buildFriendlyTarget(jump, { cuelistNumber: '1', cueNumber: '' })).toBeNull();
    expect(
      friendlyFromTarget({
        command: 'cuelist.setMaster',
        args: { cuelistNumber: 4 },
        behavior: 'fader',
      })?.values.cuelistNumber,
    ).toBe('4');
    // Extra arguments mean it is not one of the simple choices.
    expect(
      friendlyFromTarget({
        command: 'cuelist.go',
        args: { cuelistNumber: 4, extra: 1 },
        behavior: 'trigger',
      }),
    ).toBeNull();
  });

  it('derives an argument form from a command and validates it', () => {
    const def = getCommandDefinition('cuelist.release')!;
    const { fields } = argFields(def, 'trigger');
    expect(fields.map((f) => f.name)).toEqual(['cuelistNumber', 'releaseTimeSec']);
    expect(composeArgs(def, 'trigger', fields, { cuelistNumber: '2' }, '')).toEqual({
      ok: true,
      args: { cuelistNumber: 2 },
    });
    expect(composeArgs(def, 'trigger', fields, {}, '').ok).toBe(false);
    const bad = composeArgs(
      def,
      'trigger',
      fields,
      { cuelistNumber: '2', releaseTimeSec: '-1' },
      '',
    );
    expect(bad.ok).toBe(false);
    // The fader level is supplied by the control, so it is not part of the form.
    const master = getCommandDefinition('master.grand.set')!;
    expect(argFields(master, 'fader').fields).toEqual([]);
    expect(composeArgs(master, 'fader', [], {}, '').ok).toBe(true);
    expect(composeArgs(master, 'trigger', [], {}, '').ok).toBe(false);
    expect(composeArgs(master, 'fader', [], {}, '{bad').ok).toBe(false);
  });

  it('offers every command except administration of surfaces themselves', () => {
    const names = bindableCommands().map((def) => def.name);
    expect(names).toContain('cuelist.go');
    expect(names).toContain('tempo.set');
    expect(names).not.toContain('surface.learn');
    expect(names).not.toContain('binding.create');
    expect(names).not.toContain('user.create');
  });

  it('keys controls with and without channel and normalizes levels', () => {
    expect(controlKey({ kind: 'midi-note', channel: 1, number: 36 })).toBe('midi-note:1:36');
    expect(controlKey({ kind: 'osc', address: '/a' })).toBe('osc::/a');
    expect(eventLevel(0.25)).toBe(0.25);
    expect(eventLevel(127)).toBe(1);
    expect(formatNumberRange([1, 2, 3])).toBe('1-3');
    expect(formatNumberRange([1, 3])).toBe('1, 3');
  });

  it('stores the latest event per control and surface', () => {
    const store = new SurfaceActivity();
    let calls = 0;
    store.subscribe(() => calls++);
    expect(store.surface('s')).toBe(0);
    store.record('s', { kind: 'midi-cc', channel: 2, number: 7, value: 127 });
    store.record('s', { kind: 'midi-cc', channel: 2, number: 7, value: 0 });
    expect(calls).toBe(2);
    expect(store.control('s', 'midi-cc:2:7')?.level).toBe(0);
    expect(store.control('s', 'midi-cc::7')?.level).toBe(0);
    expect(store.control('s', 'midi-cc:1:7')).toBeUndefined();
    expect(store.surface('s')).toBeGreaterThan(0);
  });

  it('parses surface events and ignores unknown ones', () => {
    expect(parseSurfaceEvent({ type: 'status', surfaceId: 'a', connected: true })).not.toBeNull();
    expect(parseSurfaceEvent({ type: 'nope' })).toBeNull();
    expect(parseSurfaceEvent(null)).toBeNull();
  });
});

describe('RDM helpers', () => {
  it('checks start addresses against the footprint and lists overlaps', () => {
    expect(checkAddress(1, 10, []).problem).toBeNull();
    expect(checkAddress(503, 10, [])).toMatchObject({ problem: null, max: 503 });
    expect(checkAddress(504, 10, [])).toMatchObject({ problem: 'range', max: 503 });
    expect(checkAddress(0, 10, []).problem).toBe('range');
    expect(checkAddress(1.5, 10, []).problem).toBe('integer');
    expect(checkAddress(Number.NaN, 10, []).problem).toBe('integer');
    const others = [
      { name: 'A', start: 10, end: 12 },
      { name: 'B', start: 20, end: 25 },
    ];
    expect(checkAddress(5, 6, others).overlaps).toEqual(['A']);
    expect(checkAddress(13, 8, others).overlaps).toEqual(['B']);
    expect(checkAddress(13, 8, others.slice(0, 1)).overlaps).toEqual([]);
  });

  it('finds devices whose ranges intersect', () => {
    const a = makeDevice({ uid: 'a', startAddress: 1, footprint: 5 });
    const b = makeDevice({ uid: 'b', startAddress: 5, footprint: 3 });
    const c = makeDevice({ uid: 'c', startAddress: 9, footprint: 3 });
    expect(deviceEnd(a)).toBe(5);
    expect([...overlappingUids([a, b, c])].sort()).toEqual(['a', 'b']);
  });

  it('plans creating fixtures: only unpatched devices with a library match', () => {
    const matched = { profileId: 'p', modeId: undefined, confidence: 'exact', name: 'SlimPAR 56' };
    const devices = [
      makeDevice({ uid: 'ok', match: matched }),
      makeDevice({ uid: 'none' }),
      makeDevice({ uid: 'patched', match: matched, fixtureId: 'f1' }),
    ];
    const plan = planPatch('create', devices, [], 1);
    expect(plan.changes.map((c) => c.device.uid)).toEqual(['ok']);
    expect(plan.skipped.map((s) => [s.device.uid, s.reason])).toEqual([
      ['none', 'noMatch'],
      ['patched', 'alreadyPatched'],
    ]);
  });

  it('plans re-addressing: only patched devices that sit at another address', () => {
    const profile = makeProfile();
    const moved = makeFixture(profile, { number: 1, name: 'Wash 1', universe: 1, address: 20 });
    const same = makeFixture(profile, { number: 2, name: 'Wash 2', universe: 1, address: 4 });
    const elsewhere = makeFixture(profile, { number: 3, name: 'Wash 3', universe: 2, address: 9 });
    const free = makeFixture(profile, { number: 4, name: 'Wash 4' });
    const devices = [
      makeDevice({ uid: 'moved', startAddress: 1, fixtureId: moved.id }),
      makeDevice({ uid: 'same', startAddress: 4, fixtureId: same.id }),
      makeDevice({ uid: 'elsewhere', startAddress: 7, fixtureId: elsewhere.id }),
      makeDevice({ uid: 'free', startAddress: 8, fixtureId: free.id }),
      makeDevice({ uid: 'unlinked', startAddress: 12 }),
    ];
    const plan = planPatch('readdress', devices, [moved, same, elsewhere, free], 1);
    expect(plan.changes).toMatchObject([{ address: 20, from: 1, fixtureName: 'Wash 1' }]);
    expect(plan.skipped.map((s) => [s.device.uid, s.reason])).toEqual([
      ['same', 'sameAddress'],
      ['elsewhere', 'otherUniverse'],
      ['free', 'notPatched'],
      ['unlinked', 'notPatched'],
    ]);
  });

  it('upserts devices sorted by address', () => {
    const list = [
      makeDevice({ uid: 'b', startAddress: 9 }),
      makeDevice({ uid: 'a', startAddress: 1 }),
    ];
    const next = upsertDevice(list, makeDevice({ uid: 'b', startAddress: 0 + 20, label: 'x' }));
    expect(next.map((d) => d.uid)).toEqual(['a', 'b']);
    expect(next[1]?.label).toBe('x');
  });
});
