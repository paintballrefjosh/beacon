import { createSocket } from 'node:dgram';
import type { AuditEntry, Binding, PlaybackState, SurfaceEvent, SurfaceView } from '@beacon/core';
import { bytesToHex, encodeMidi, encodeMsc, encodeOsc, oscFloat } from '@beacon/surfaces';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { disposeAll } from './helpers.js';
import { TestSocket, closeSockets } from './ws-helpers.js';
import {
  addApc,
  APC,
  applyCuelistPlayback,
  makeCuelists,
  sleep,
  surfaceHarness,
  waitUntil,
} from './surfaces-helpers.js';
import type { SurfaceHarness } from './surfaces-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

// APC mini mk2 (template "akai-apc-mini-mk2"): pad row 1 (GO) column 2 is note 1, the LED of
// "cuelist.active" is note-on ch 7 velocity 21 when active and ch 1 velocity 21 when idle.
const GO_PAD_COL2 = 1;
const noteOn = (note: number, velocity = 127, channel = 1): number[] => [
  0x90 | (channel - 1),
  note,
  velocity,
];
const noteOff = (note: number, channel = 1): number[] => [0x80 | (channel - 1), note, 0];
const cc = (controller: number, value: number, channel = 1): number[] => [
  0xb0 | (channel - 1),
  controller,
  value,
];
const hex = (bytes: ArrayLike<number>): string => bytesToHex(bytes);
const LED_ACTIVE = hex(encodeMidi({ type: 'noteOn', channel: 7, note: GO_PAD_COL2, velocity: 21 }));
const LED_IDLE = hex(encodeMidi({ type: 'noteOn', channel: 1, note: GO_PAD_COL2, velocity: 21 }));
const LED_OFF = hex(encodeMidi({ type: 'noteOn', channel: 1, note: GO_PAD_COL2, velocity: 0 }));

const sentHex = (h: SurfaceHarness, port = APC): string[] => h.driver.sent(port).map((b) => hex(b));
const lastForNote = (h: SurfaceHarness, note: number): string | undefined =>
  sentHex(h)
    .filter((m) => m.split(' ')[1] === note.toString(16).padStart(2, '0'))
    .at(-1);

/** Press and release a pad. */
function press(h: SurfaceHarness, note: number): void {
  h.driver.inject(APC, noteOn(note));
  h.driver.inject(APC, noteOff(note));
}

const playback = async (h: SurfaceHarness) => {
  h.server.services.program.ensureFresh();
  return (await h.get<PlaybackState>('/playback')).body;
};
const activeCue = async (h: SurfaceHarness, number: number): Promise<string | null | undefined> =>
  (await playback(h)).cuelists.find((l) => l.number === number)?.activeCueNumber;
const auditOf = (h: SurfaceHarness, command: string): AuditEntry[] =>
  h.server.services.system.audit.query({ command });
const fake = (h: SurfaceHarness) => h.server.services.engine as FakeEngine;
const masterOf = (h: SurfaceHarness, number: number): number | undefined => {
  const id = h.server.services.program
    .current()
    ?.program.cuelists.find((l) => l.number === number)?.id;
  return fake(h)
    .playbackStates()
    .find((s) => s.cuelistId === id)?.master;
};

describe('M7 exit: an APC mini mk2 runs cuelists with LED feedback', () => {
  it('GO pad, LEDs, master fader with pickup, release', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);

    // On connect the LEDs get their idle colors (a full refresh).
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'idle LEDs on connect');
    expect(await activeCue(h, 2)).toBeNull();

    // Press the GO pad of column 2: cuelist 2 (and only that) goes.
    press(h, GO_PAD_COL2);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_ACTIVE, 'active LED');
    expect(await activeCue(h, 2)).toBe('1');
    expect(await activeCue(h, 1)).toBeNull();
    expect(await activeCue(h, 3)).toBeNull();
    // Column 1's pad is still idle.
    expect(lastForNote(h, 0)).toBe(
      hex(encodeMidi({ type: 'noteOn', channel: 1, note: 0, velocity: 21 })),
    );

    // The audit log shows the command came in via the surface.
    const row = auditOf(h, 'cuelist.go')[0];
    expect(row).toMatchObject({ ok: true });
    expect(row?.actor).toEqual({
      kind: 'surface',
      id: surface.id,
      displayName: 'APC',
      via: 'surface',
    });

    // Soft takeover: the cuelist master is 1, the physical fader (CC 49) starts at 0 and is
    // ignored until it reaches the master.
    await h.ok('cuelist.setMaster', {
      cuelistId: (await playback(h)).cuelists.find((l) => l.number === 2)?.cuelistId,
      level: 0.5,
    });
    await waitUntil(() => masterOf(h, 2) === 0.5, 'master 0.5');
    h.driver.inject(APC, cc(49, 0));
    h.driver.inject(APC, cc(49, 20));
    await sleep(60);
    expect(masterOf(h, 2)).toBe(0.5);
    h.driver.inject(APC, cc(49, 64)); // 0.504: within tolerance of 0.5 -> picked up
    await waitUntil(() => Math.abs((masterOf(h, 2) ?? 0) - 64 / 127) < 1e-6, 'fader picked up');
    await sleep(30);
    h.driver.inject(APC, cc(49, 127));
    await waitUntil(() => masterOf(h, 2) === 1, 'fader at full');
    // The master fader's feedback is not touched by the GO pad LEDs.
    expect(auditOf(h, 'cuelist.setMaster').some((r) => r.actor.kind === 'surface')).toBe(true);

    // Releasing the cuelist (here from the UI) puts the LED back to idle.
    const id = (await playback(h)).cuelists.find((l) => l.number === 2)?.cuelistId;
    await h.ok('cuelist.release', { cuelistId: id });
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'LED idle after release');
    expect(await activeCue(h, 2)).toBeNull();

    // The release pad (row 3, note 17) of column 2 releases from the surface too.
    press(h, GO_PAD_COL2);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_ACTIVE, 'active again');
    press(h, 17);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'idle after surface release');
  });

  it('pads of cuelists the show does not have do nothing', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 2);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    press(h, 4); // column 5 -> cuelist 5
    await sleep(60);
    expect(auditOf(h, 'cuelist.go')).toHaveLength(0);
  });

  it('keeps running playback commands while Show Lock is on', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    await h.ok('show.lock');
    press(h, GO_PAD_COL2);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_ACTIVE, 'go under lock');
    expect(auditOf(h, 'cuelist.go')[0]?.ok).toBe(true);
  });
});

describe('surface actor permissions', () => {
  it('can run playback but nothing else (Operator-level, never edits)', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-note', number: 30 },
      command: 'settings.update',
      args: { 'mcp.enabled': false },
      behavior: 'trigger',
    });
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-note', number: 31 },
      command: 'surface.delete',
      args: { surfaceId: surface.id },
      behavior: 'trigger',
    });
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-note', number: 32 },
      command: 'master.grand.set',
      args: { level: 0.25 },
      behavior: 'trigger',
    });
    press(h, 30);
    press(h, 31);
    press(h, 32);
    await waitUntil(() => auditOf(h, 'master.grand.set').length === 1, 'grand master audit');
    await waitUntil(() => auditOf(h, 'surface.delete').length === 1, 'delete audit');
    expect(auditOf(h, 'settings.update')[0]).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
    expect(auditOf(h, 'surface.delete')[0]).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
    expect(auditOf(h, 'master.grand.set')[0]).toMatchObject({ ok: true });
    expect(auditOf(h, 'master.grand.set')[0]?.actor.via).toBe('surface');
    expect(h.server.services.live.grandMaster).toBe(0.25);
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toHaveLength(1);
  });

  it('follows the Operator role overrides', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-note', number: 32 },
      command: 'master.grand.set',
      args: { level: 0.25 },
      behavior: 'trigger',
    });
    await h.ok('role.setPermissions', { overrides: { operator: { 'playback.run': false } } });
    press(h, 32);
    await waitUntil(() => auditOf(h, 'master.grand.set').length === 1, 'audit');
    expect(auditOf(h, 'master.grand.set')[0]).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
  });
});

describe('fader pickup against the Grand Master', () => {
  it('ignores the fader until it reaches the live master', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    await applyCuelistPlayback(h, surface.id);
    await h.ok('master.grand.set', { level: 0.6 });
    h.driver.inject(APC, cc(56, 0));
    await sleep(50);
    expect(h.server.services.live.grandMaster).toBe(0.6);
    h.driver.inject(APC, cc(56, 76)); // 0.598: within tolerance of 0.6 -> picked up
    h.driver.inject(APC, cc(56, 127));
    await waitUntil(() => h.server.services.live.grandMaster === 1, 'picked up');
  });
});

describe('learn', () => {
  it('the next control becomes a binding; events go out on the surfaces topic', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    const surface = await addApc(h);
    const url = await h.server.listen();
    const ws = await TestSocket.connect(url, { cookie: h.admin.cookie });
    await ws.request({ id: 's', type: 'subscribe', topics: ['surfaces'] });
    // Right after subscribing the current status of every surface arrives.
    const initial = await ws.waitFor(
      (m) => m.type === 'event' && (m.data as SurfaceEvent).type === 'status',
    );
    expect(initial.data).toMatchObject({ surfaceId: surface.id, connected: true, learning: false });

    const armed = await h.ok<{ armed: boolean }>('surface.learn', {
      surfaceId: surface.id,
      target: { command: 'cuelist.go', args: { cuelistNumber: 3 }, behavior: 'trigger' },
    });
    expect(armed.armed).toBe(true);
    await ws.waitFor((m) => (m.data as SurfaceEvent | undefined)?.type === 'learning');
    expect((await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body.status.learning).toBe(true);

    // While armed the control is swallowed: no GO happens.
    press(h, 40);
    const learned = await ws.waitFor(
      (m) => (m.data as SurfaceEvent | undefined)?.type === 'learned',
    );
    const binding = (learned.data as { binding: Binding }).binding;
    expect(binding).toMatchObject({
      surfaceId: surface.id,
      input: { kind: 'midi-note', channel: 1, number: 40 },
      command: 'cuelist.go',
      args: { cuelistNumber: 3 },
      behavior: 'trigger',
    });
    expect(auditOf(h, 'cuelist.go')).toHaveLength(0);
    expect((await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body).toEqual([binding]);
    expect((await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body.status.learning).toBe(false);
    // Saved through binding.create as the user who armed it: audited as them, and undoable.
    expect(auditOf(h, 'binding.create')[0]?.actor.kind).toBe('user');

    // The new binding works at once.
    press(h, 40);
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 1, 'learned binding fires');
    expect(await activeCue(h, 3)).toBe('1');

    await h.ok('undo', {});
    expect((await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body).toEqual([]);
  });

  it('can be cancelled, re-armed, and gives up after the timeout', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 1);
    const surface = await addApc(h);
    const target = { command: 'cuelist.go', args: { cuelistNumber: 1 }, behavior: 'trigger' };
    expect(
      (await h.ok<{ wasArmed: boolean }>('surface.cancelLearn', { surfaceId: surface.id }))
        .wasArmed,
    ).toBe(false);
    await h.ok('surface.learn', { surfaceId: surface.id, target });
    expect(
      (await h.ok<{ wasArmed: boolean }>('surface.cancelLearn', { surfaceId: surface.id }))
        .wasArmed,
    ).toBe(true);
    press(h, 41);
    await sleep(40);
    expect((await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body).toEqual([]);

    // Armed but forgotten: it expires (400 ms in this harness) instead of eating a later press.
    await h.ok('surface.learn', { surfaceId: surface.id, target });
    await waitUntil(
      () => !h.server.services.surfaces.status(surface.id).learning,
      'learn timeout',
      3000,
    );
    press(h, 42);
    await sleep(40);
    expect((await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body).toEqual([]);
  });

  it('refuses to learn on a disabled surface or an unknown command', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h, { enabled: false });
    const target = { command: 'cuelist.go', args: { cuelistNumber: 1 }, behavior: 'trigger' };
    expect((await h.run('surface.learn', { surfaceId: surface.id, target })).status).toBe(409);
    await h.ok('surface.update', { surfaceId: surface.id, enabled: true });
    expect(
      (
        await h.run('surface.learn', {
          surfaceId: surface.id,
          target: { ...target, command: 'nope.nope' },
        })
      ).status,
    ).toBe(400);
  });
});

describe('MIDI Show Control', () => {
  it('GO, jump and ALL_OFF for the surface device id; other ids and surfaces without MSC are ignored', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    await addApc(h, { mscDeviceId: 3 });
    const send = (m: Parameters<typeof encodeMsc>[0]) => h.driver.inject(APC, encodeMsc(m));

    // GO with only a Q_list: cuelist.go on list 2.
    send({ deviceId: 3, command: 'GO', data: Uint8Array.of(0x00, 0x32) });
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 1, 'msc go');
    expect(await activeCue(h, 2)).toBe('1');
    expect(auditOf(h, 'cuelist.go')[0]?.actor.via).toBe('surface');

    // GO with a Q_number and Q_list: jump.
    send({ deviceId: 3, command: 'GO', cue: '1', cueList: '3' });
    await waitUntil(() => auditOf(h, 'cuelist.jump').length === 1, 'msc jump');
    expect(await activeCue(h, 3)).toBe('1');

    // Another device id: ignored. All-call 0x7F: answered.
    send({ deviceId: 4, command: 'ALL_OFF' });
    await sleep(50);
    expect(await activeCue(h, 3)).toBe('1');
    send({ deviceId: 0x7f, command: 'ALL_OFF' });
    await waitUntil(() => auditOf(h, 'cuelist.releaseAll').length === 1, 'all off');
    expect(await activeCue(h, 3)).toBeNull();

    // GO_OFF releases one list.
    send({ deviceId: 3, command: 'GO', data: Uint8Array.of(0x00, 0x31) });
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 2, 'go list 1');
    send({ deviceId: 3, command: 'GO_OFF', cue: '1', cueList: '1' });
    await waitUntil(() => auditOf(h, 'cuelist.release').length === 1, 'go off');
    expect(await activeCue(h, 1)).toBeNull();
  });

  it('is off unless mscDeviceId is set', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 2);
    const surface = await addApc(h);
    h.driver.inject(APC, encodeMsc({ deviceId: 0, command: 'GO', cue: '1', cueList: '1' }));
    await sleep(50);
    expect(auditOf(h, 'cuelist.jump')).toHaveLength(0);
    await h.ok('surface.update', { surfaceId: surface.id, mscDeviceId: 0 });
    h.driver.inject(APC, encodeMsc({ deviceId: 0, command: 'GO', cue: '1', cueList: '1' }));
    await waitUntil(() => auditOf(h, 'cuelist.jump').length === 1, 'msc on');
  });
});

describe('MIDI clock', () => {
  it('drives tempo.set while clock arrives, only for surfaces with clockIn', async () => {
    const clock = { t: 1000 };
    const h = await surfaceHarness({ manager: { monotonicNow: () => clock.t } });
    const surface = await addApc(h);
    const ticks = (bpm: number, n: number) => {
      for (let i = 0; i < n; i++) {
        clock.t += 60_000 / (bpm * 24);
        h.driver.inject(APC, [0xf8]);
      }
    };
    ticks(140, 60);
    await sleep(30);
    expect(auditOf(h, 'tempo.set')).toHaveLength(0); // clockIn is off

    await h.ok('surface.update', { surfaceId: surface.id, clockIn: true });
    h.driver.inject(APC, [0xfa]); // start
    ticks(140, 60);
    await waitUntil(() => auditOf(h, 'tempo.set').length >= 1, 'tempo from clock');
    const row = auditOf(h, 'tempo.set')[0];
    expect(row?.actor.via).toBe('surface');
    expect(row?.input).toEqual({ bpm: 140 });
    expect(h.server.services.playback.tempo().bpm).toBeCloseTo(140, 0);

    // Clock stops: nothing more happens.
    const before = auditOf(h, 'tempo.set').length;
    await sleep(60);
    expect(auditOf(h, 'tempo.set')).toHaveLength(before);
  });
});

describe('hot-plug', () => {
  it('connects when the device appears and reconnects (matching the port name) after a replug', async () => {
    const h = await surfaceHarness({ devices: [] });
    await makeCuelists(h, 3);
    const alsa = (n: number) => `APC mini mk2 MIDI 1 ${n}:0`;
    const surface = await addApc(h, {
      templateId: 'akai-apc-mini-mk2',
      midi: { inputName: alsa(20), outputName: alsa(20) },
    });
    await applyCuelistPlayback(h, surface.id);
    const status = () => h.server.services.surfaces.status(surface.id);
    expect(status().connected).toBe(false);
    expect(status().error).toContain('not connected');

    h.driver.plug(alsa(24)); // the OS numbered it differently: matched by name
    expect(status()).toMatchObject({ connected: true });
    expect(status().error).toBeUndefined();
    await waitUntil(() => h.driver.sent(alsa(24)).length > 0, 'LEDs after plug');
    // Input works on the renamed port.
    h.driver.inject(alsa(24), noteOn(GO_PAD_COL2));
    h.driver.inject(alsa(24), noteOff(GO_PAD_COL2));
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 1, 'go after plug');
    await waitUntil(() => h.driver.sent(alsa(24)).some((b) => hex(b) === LED_ACTIVE), 'LED');

    // Unplug: disconnected. Replug: connected again and the LEDs are redrawn in full.
    h.driver.unplug(alsa(24));
    expect(status().connected).toBe(false);
    h.driver.plug(alsa(28));
    expect(status().connected).toBe(true);
    await waitUntil(
      () => h.driver.sent(alsa(28)).some((b) => hex(b) === LED_ACTIVE),
      'active LED redrawn after replug',
    );
    h.driver.inject(alsa(28), noteOn(GO_PAD_COL2 + 1));
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 2, 'input after replug');
  });

  it('reports a missing output port but still takes input', async () => {
    const h = await surfaceHarness({ devices: [] });
    h.driver.plug('Controller', { output: false });
    const surface = await addApc(h, {
      midi: { inputName: 'Controller', outputName: 'Controller' },
    });
    const status = h.server.services.surfaces.status(surface.id);
    expect(status.connected).toBe(true);
    expect(status.error).toContain('no LED feedback');
    h.driver.plug('Controller'); // now with an output
    expect(h.server.services.surfaces.status(surface.id).error).toBeUndefined();
  });

  it('closes ports of deleted, disabled and re-pointed surfaces', async () => {
    const h = await surfaceHarness({ devices: [APC, 'Second'] });
    const surface = await addApc(h);
    expect(h.driver.openInputs(APC)).toBe(1);
    await h.ok('surface.update', { surfaceId: surface.id, enabled: false });
    expect(h.driver.openInputs(APC)).toBe(0);
    expect((await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body.status).toMatchObject({
      connected: false,
      error: 'Disabled',
    });
    await h.ok('surface.update', { surfaceId: surface.id, enabled: true });
    expect(h.driver.openInputs(APC)).toBe(1);
    await h.ok('surface.update', { surfaceId: surface.id, midi: { inputName: 'Second' } });
    expect(h.driver.openInputs(APC)).toBe(0);
    expect(h.driver.openInputs('Second')).toBe(1);
    await h.ok('surface.delete', { surfaceId: surface.id });
    expect(h.driver.openInputs('Second')).toBe(0);
  });

  it('the MIDI driver going away is a status, not a crash', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    h.driver.setUnavailable('no ALSA sequencer');
    expect(h.server.services.surfaces.status(surface.id)).toMatchObject({
      connected: false,
      error: 'no ALSA sequencer',
    });
    h.driver.setUnavailable(undefined);
    expect(h.server.services.surfaces.status(surface.id).connected).toBe(true);
  });
});

describe('feedback', () => {
  it('sends only changes, blanks LEDs on disable and on shutdown, refreshes periodically', async () => {
    const h = await surfaceHarness({ manager: { feedbackRefreshMs: 250 } });
    await makeCuelists(h, 3);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'initial');

    // Nothing changes: nothing is sent (until the periodic refresh).
    h.driver.clearSent(APC);
    h.server.services.surfaces.flushFeedback();
    h.server.services.surfaces.flushFeedback();
    expect(sentHex(h).filter((m) => m === LED_IDLE).length).toBeLessThanOrEqual(1);

    // The periodic full refresh redraws everything.
    h.driver.clearSent(APC);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'periodic refresh', 4000);

    // Disabling the surface blanks it (velocity 0, not the dim idle color).
    await h.ok('surface.update', { surfaceId: surface.id, enabled: false });
    expect(lastForNote(h, GO_PAD_COL2)).toBe(LED_OFF);

    // Re-enable, then shut the server down: LEDs are blanked again.
    await h.ok('surface.update', { surfaceId: surface.id, enabled: true });
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'lit again');
    press(h, GO_PAD_COL2);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_ACTIVE, 'active');
    await h.server.dispose();
    expect(lastForNote(h, GO_PAD_COL2)).toBe(LED_OFF);
  });

  it('is rate limited: a burst of state changes produces bounded output', async () => {
    const h = await surfaceHarness({ manager: { feedbackIntervalMs: 20 } });
    await makeCuelists(h, 3);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_IDLE, 'initial');
    const ids = (await playback(h)).cuelists.map((l) => l.cuelistId);
    const list2 = (await playback(h)).cuelists.find((l) => l.number === 2)?.cuelistId;
    h.driver.clearSent(APC);
    const started = Date.now();
    for (let i = 0; i < 40; i++) {
      await h.ok('cuelist.go', { cuelistId: list2 });
      await h.ok('cuelist.release', { cuelistId: list2 });
    }
    await sleep(80);
    const elapsed = (Date.now() - started) / 1000;
    expect(ids.length).toBeGreaterThan(0);
    // One flush per 20 ms at most: never more than 50 Hz.
    const flushes = sentHex(h).filter((m) => m === LED_ACTIVE || m === LED_IDLE).length;
    expect(flushes).toBeLessThanOrEqual(Math.ceil(elapsed * 50) + 2);
  });

  it('pushes master levels to motor-fader style feedback and blackout to its LED', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    // Scene button 1 (note 112) lights with blackout; a CC "motor fader" follows the Grand Master.
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-note', channel: 1, number: 112 },
      command: 'master.blackout.toggle',
      args: {},
      behavior: 'trigger',
      feedback: {
        kind: 'midi-note',
        source: { kind: 'master.blackout' },
        on: { value: 5 },
        off: { value: 0 },
      },
    });
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'midi-cc', channel: 1, number: 56 },
      command: 'master.grand.set',
      args: {},
      behavior: 'fader',
      feedback: { kind: 'midi-cc', source: { kind: 'master.grand' } },
    });
    await waitUntil(() => lastForNote(h, 112) === '90 70 00', 'blackout off');
    await waitUntil(() => sentHex(h).at(-1) !== undefined, 'sent');
    await h.ok('master.grand.set', { level: 0.5 });
    await waitUntil(() => sentHex(h).includes('b0 38 40'), 'grand master 0.5 -> 64');
    await h.ok('master.blackout.toggle', {});
    await waitUntil(() => lastForNote(h, 112) === '90 70 05', 'blackout on');
  });
});

describe('activity monitor and status events', () => {
  it('streams input at <= 20 Hz to subscribers with surfaces.configure only, and status changes', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    const url = await h.server.listen();
    const admin = await TestSocket.connect(url, { cookie: h.admin.cookie });
    const operator = await TestSocket.connect(url, { cookie: h.operator.cookie });
    await admin.request({ id: 'a', type: 'subscribe', topics: ['surfaces'] });
    await operator.request({ id: 'o', type: 'subscribe', topics: ['surfaces'] });

    for (let v = 1; v <= 60; v++) h.driver.inject(APC, cc(49, v));
    await waitUntil(
      () =>
        admin.data<SurfaceEvent>('surfaces').some((e) => e.type === 'input' && e.event.raw === 60),
      'last input delivered',
    );
    const inputs = admin.data<SurfaceEvent>('surfaces').filter((e) => e.type === 'input');
    expect(inputs.length).toBeLessThan(10);
    expect(inputs[0]).toMatchObject({
      surfaceId: surface.id,
      event: { kind: 'midi-cc', channel: 1, number: 49 },
    });
    expect(operator.data<SurfaceEvent>('surfaces').some((e) => e.type === 'input')).toBe(false);

    // Status changes reach both.
    h.driver.unplug(APC);
    for (const s of [admin, operator]) {
      await s.waitFor(
        (m) =>
          (m.data as SurfaceEvent | undefined)?.type === 'status' &&
          (m.data as { connected: boolean }).connected === false,
      );
    }
    // lastInputAt is exposed over REST.
    const view = (await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body;
    expect(view.status.lastInputAt).not.toBeNull();
  });

  it('does not build activity events when nobody listens', async () => {
    const h = await surfaceHarness();
    await addApc(h);
    const events: unknown[] = [];
    h.server.services.bus.subscribe((e) => {
      if (e.topic === 'surfaces') events.push(e.data);
    });
    // No WebSocket is subscribed (the hub is the gate), so no `input` events are published.
    await h.server.listen();
    h.driver.inject(APC, cc(49, 10));
    await sleep(60);
    expect(events.some((e) => (e as SurfaceEvent).type === 'input')).toBe(false);
  });
});

describe('OSC over loopback UDP', () => {
  async function freePort(): Promise<number> {
    const socket = createSocket('udp4');
    await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
    const { port } = socket.address();
    socket.close();
    return port;
  }

  it('OSC in runs commands, OSC feedback goes out to the feedback host', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    const listenPort = await freePort();
    const receiver = createSocket('udp4');
    await new Promise<void>((r) => receiver.bind(0, '127.0.0.1', r));
    const received: { address: string; value: number }[] = [];
    const { decodeOsc } = await import('@beacon/surfaces');
    receiver.on('message', (data) => {
      const msg = decodeOsc(new Uint8Array(data)) as { address: string; args: { value: number }[] };
      received.push({ address: msg.address, value: msg.args[0]?.value ?? NaN });
    });
    const surface = await h.ok<{ id: string }>('surface.create', {
      name: 'TouchOSC',
      kind: 'osc',
      osc: { listenPort, feedbackHost: '127.0.0.1', feedbackPort: receiver.address().port },
      enabled: true,
    });
    await h.server.services.surfaces.settle();
    expect(h.server.services.surfaces.status(surface.id).connected).toBe(true);
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'osc', address: '/cue/2/go' },
      command: 'cuelist.go',
      args: { cuelistNumber: 2 },
      behavior: 'trigger',
      feedback: {
        kind: 'osc',
        address: '/cue/2/active',
        source: { kind: 'cuelist.active', cuelistNumber: 2 },
      },
    });
    await h.ok('binding.create', {
      surfaceId: surface.id,
      input: { kind: 'osc', address: '/fader/3' },
      command: 'cuelist.setMaster',
      args: { cuelistNumber: 3 },
      behavior: 'fader',
    });

    // Feedback: the initial state arrives (inactive = 0).
    await waitUntil(
      () => received.some((m) => m.address === '/cue/2/active' && m.value === 0),
      'osc feedback idle',
    );

    const sender = createSocket('udp4');
    const send = (address: string, ...values: number[]) =>
      new Promise<void>((resolve) =>
        sender.send(
          encodeOsc({ address, args: values.map((v) => oscFloat(v)) }),
          listenPort,
          '127.0.0.1',
          () => resolve(),
        ),
      );
    await send('/cue/2/go'); // no arguments needed: a momentary press
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 1, 'osc go');
    expect(auditOf(h, 'cuelist.go')[0]?.actor).toMatchObject({ kind: 'surface', via: 'surface' });
    expect(await activeCue(h, 2)).toBe('1');
    await waitUntil(
      () => received.some((m) => m.address === '/cue/2/active' && m.value === 1),
      'osc feedback active',
    );

    await send('/fader/3', 0.25);
    await waitUntil(() => masterOf(h, 3) === 0.25, 'osc fader');
    // Garbage datagrams are ignored.
    sender.send(Buffer.from('not osc'), listenPort, '127.0.0.1');
    await sleep(30);
    expect(h.server.services.surfaces.status(surface.id).connected).toBe(true);
    sender.close();
    receiver.close();
  });

  it('reports a UDP port that is already taken without failing', async () => {
    const h = await surfaceHarness();
    const blocker = createSocket('udp4');
    await new Promise<void>((r) => blocker.bind(0, '127.0.0.1', r));
    const port = blocker.address().port;
    const surface = await h.ok<{ id: string }>('surface.create', {
      name: 'Busy',
      kind: 'osc',
      osc: { listenPort: port },
      enabled: true,
    });
    await h.server.services.surfaces.settle();
    const view = (await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body;
    expect(view.status.connected).toBe(false);
    expect(view.status.error).toContain('EADDRINUSE');
    const ports = (
      await h.get<{ osc: { listening: { ok: boolean; port: number }[] } }>('/surfaces/ports')
    ).body;
    expect(ports.osc.listening).toMatchObject([{ port, ok: false }]);
    blocker.close();
    // Deleting the surface while its socket is closed is fine.
    await h.ok('surface.delete', { surfaceId: surface.id });
  });
});

describe('fake MIDI dev routes', () => {
  it('inject, plug and read what was sent, over REST', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 3);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    const post = (path: string, body: unknown) =>
      h.server.app.inject({
        method: 'POST',
        url: `/api/v1${path}`,
        headers: { cookie: h.admin.cookie },
        payload: body as object,
      });
    expect(
      (await post('/surfaces/fake/inject', { port: APC, bytes: noteOn(GO_PAD_COL2) })).statusCode,
    ).toBe(200);
    await post('/surfaces/fake/inject', { port: APC, bytes: noteOff(GO_PAD_COL2) });
    await waitUntil(() => auditOf(h, 'cuelist.go').length === 1, 'go via dev route');
    await waitUntil(() => lastForNote(h, GO_PAD_COL2) === LED_ACTIVE, 'led');
    const sent = await h.server.app.inject({
      method: 'GET',
      url: `/api/v1/surfaces/fake/sent?port=${encodeURIComponent(APC)}`,
      headers: { cookie: h.admin.cookie },
    });
    expect(sent.json<{ messages: string[] }>().messages).toContain(LED_ACTIVE);
    await post('/surfaces/fake/plug', { port: APC, present: false });
    expect(h.server.services.surfaces.status(surface.id).connected).toBe(false);
  });
});

describe('bindings stored before Blind mode was removed', () => {
  it('keep working: only the light that showed Blind is dropped', async () => {
    const h = await surfaceHarness();
    await makeCuelists(h, 2);
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    const bindings = await applyCuelistPlayback(h, surface.id);
    const { db, surfaces } = h.server.services.system;
    const lit = bindings.find((b) => b.feedback) as Binding;
    const old = { ...lit, feedback: { ...lit.feedback, source: { kind: 'programmer.blind' } } };
    db.prepare('UPDATE bindings SET data = ? WHERE id = ?').run(JSON.stringify(old), lit.id);

    const { feedback: _light, ...rest } = lit;
    expect(surfaces.getBinding(lit.id)).toEqual(rest);
    expect(surfaces.listBindings()).toHaveLength(bindings.length);
  });
});
