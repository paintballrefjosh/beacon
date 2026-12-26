import { afterEach, describe, expect, it } from 'vitest';
import type { CueEvent, EngineHost, MemorySinkMessage, PlaybackEvent } from '../src/index.js';
import { createMemoryHost, waitFor } from './helpers.js';
import { cue, cuelist, program, slot, slotValues } from './program-helper.js';

const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
});

function setup() {
  const made = createMemoryHost({ universeCount: 2 });
  hosts.push(made.host);
  const playback: PlaybackEvent[] = [];
  const cueEvents: CueEvent[] = [];
  const slotBuffers: number[] = [];
  const errors: string[] = [];
  made.host.on('playback', (e) => playback.push(e));
  made.host.on('cueEvent', (e) => cueEvents.push(e));
  made.host.on('slotBuffer', (e) => slotBuffers.push(e.slotCount));
  made.host.on('error', (e) => errors.push(e.message));
  return { ...made, playback, cueEvents, slotBuffers, errors };
}

const slots = () => [
  slot({ key: 'f1/Dimmer', address: 1 }),
  slot({ key: 'f1/Pan', address: 2, resolution: 16, intensity: false }),
  slot({ key: 'f2/Dimmer', universe: 2, address: 10 }),
];

const who = (id: string) => ({ kind: 'token', id, displayName: id, via: 'api' }) as const;

describe('EngineHost playback integration (worker + MemorySink)', () => {
  it('says who started and released each cue, and nobody for a follow', async () => {
    const { host, cueEvents } = setup();
    await host.start();
    const follow = cue('c3', { 0: 0.5 }, { trigger: { kind: 'follow', waitSec: 0 } });
    const cues = [cue('c1', { 0: 1 }), cue('c2', { 0: 0 }), follow];
    host.loadProgram(program(slots(), [cuelist('L', cues, { releaseTimeSec: 0.1 })]));
    host.go('L', who('ann'));
    host.go('L', who('bob')); // in the same frame
    const heard = () => cueEvents.map((e) => `${e.kind} ${e.cueId} ${e.by?.id ?? '-'}`);
    await waitFor(() => heard().includes('completed c3 -'), 5000, 'the follow');
    expect(heard().filter((e) => e.startsWith('started'))).toEqual([
      'started c1 ann',
      'started c2 bob',
      'started c3 -',
    ]);
    expect(heard()).toContain('completed c2 bob');
    host.release('L', undefined, who('ann'));
    await waitFor(() => heard().includes('released c3 ann'), 5000, 'the release');
    host.jump('L', 0, who('bob'));
    host.releaseAll(0);
    await waitFor(() => heard().includes('released c1 -'), 5000, 'the second release');

    // GO and follows are normal play; Back and jumps are direct, unless it is timecode.
    const from = cueEvents.length;
    host.go('L');
    host.jump('L', 1);
    host.back('L');
    host.jump('L', 0, undefined, false);
    const started = () => cueEvents.slice(from).filter((e) => e.kind === 'started');
    await waitFor(() => started().length === 4, 5000, 'four starts');
    expect(started().map((e) => e.direct)).toEqual([false, true, true, false]);
  });

  it('GO changes the DMX output within 1-2 frames and streams state and events', async () => {
    const { host, messages, playback, cueEvents, slotBuffers } = setup();
    await host.start();
    expect(host.getSlotValues()).toBeNull();

    host.loadProgram(
      program(slots(), [
        cuelist('L', [cue('c1', { 0: 1, 1: 0.5, 2: 0.5 }), cue('c2', { 0: 0 })], {
          releaseTimeSec: 0.2,
        }),
      ]),
    );
    await waitFor(() => host.getSlotValues() !== null, 5000, 'slot buffer');
    expect(slotBuffers).toEqual([3]);
    await host.waitForFrames(3);
    expect(host.getUniverse(1)[0]).toBe(0);

    const frameAtGo = host.frameCount;
    host.go('L');
    await waitFor(
      () =>
        messages.some(
          (m) =>
            m.kind === 'memory-frame' &&
            m.universes.some((u) => u.universe === 1 && u.data[0] === 255),
        ),
      5000,
      'first changed DMX frame',
    );
    const first = messages.find(
      (m): m is Extract<MemorySinkMessage, { kind: 'memory-frame' }> =>
        m.kind === 'memory-frame' && m.universes.some((u) => u.universe === 1 && u.data[0] === 255),
    );
    // Applied on the next frame: 1 frame, plus at most 1-2 of scheduling slack on a busy CI box.
    expect((first?.frame ?? 99) - frameAtGo).toBeLessThanOrEqual(3);
    const u1 = first?.universes.find((u) => u.universe === 1)?.data;
    expect(u1?.[1]).toBe(128); // 16-bit pan 0.5 -> 0x8000 (coarse, fine)
    expect(u1?.[2]).toBe(0);
    expect(host.getUniverse(2)[9]).toBe(128);

    // Live slot values (SharedArrayBuffer) and playback/cue events.
    const slotValuesNow = host.getSlotValues();
    expect(slotValuesNow?.[0]).toBeCloseTo(1);
    expect(slotValuesNow?.[2]).toBeCloseTo(0.5);
    await waitFor(() => playback.length > 0, 5000, 'playback event');
    const state = playback.at(-1)?.states[0];
    expect(playback.at(-1)?.programVersion).toBe(1);
    expect(state).toMatchObject({ cuelistId: 'L', activeCueId: 'c1', activeCueIndex: 0 });
    expect(cueEvents.map((e) => e.kind + ':' + e.cueId)).toEqual(
      expect.arrayContaining(['started:c1', 'completed:c1']),
    );
    expect(Math.abs((cueEvents[0]?.at ?? 0) - Date.now())).toBeLessThan(5000);

    // Release fades out (0.2 s) and deactivates.
    host.release('L');
    await waitFor(() => host.getUniverse(1)[0] === 0, 5000, 'released output');
    await waitFor(
      () =>
        playback.at(-1)?.states[0]?.activeCueIndex === -1 && !playback.at(-1)?.states[0]?.releasing,
      5000,
      'released state',
    );
    expect(cueEvents.some((e) => e.kind === 'released')).toBe(true);
  });

  it('fades through intermediate DMX values and honours masters, programmer and parked', async () => {
    const { host, messages } = setup();
    await host.start();
    host.loadProgram(
      program(slots(), [
        cuelist('L', [cue('c1', { 0: 1 }, { timing: { fadeSec: 0.5 } })]),
        cuelist('M', [cue('m1', { 2: 1 })]),
      ]),
    );
    host.go('L');
    await waitFor(() => host.getUniverse(1)[0] === 255, 5000, 'fade end');
    const seen = new Set<number>();
    for (const m of messages) {
      if (m.kind !== 'memory-frame') continue;
      for (const u of m.universes) if (u.universe === 1) seen.add(u.data[0] ?? 0);
    }
    expect([...seen].some((v) => v > 0 && v < 255)).toBe(true);

    host.setCuelistMaster('L', 0.5);
    await waitFor(() => host.getUniverse(1)[0] === 128, 5000, 'cuelist master');

    host.setProgrammer(slotValues({ 0: 1 }), 0);
    await waitFor(() => host.getUniverse(1)[0] === 255, 5000, 'programmer');
    host.setParked(slotValues({ 0: 0.25 }));
    await waitFor(() => host.getUniverse(1)[0] === 64, 5000, 'parked');
    host.setParked(slotValues({}));
    host.clearProgrammer(0);
    await waitFor(() => host.getUniverse(1)[0] === 128, 5000, 'cleared');

    host.setGrandMaster(0.5);
    await waitFor(() => host.getUniverse(1)[0] === 64, 5000, 'grand master');
    host.setBlackout(true);
    await waitFor(() => host.getUniverse(1)[0] === 0, 5000, 'blackout');
    // A raw channel test still wins over everything.
    host.setChannel(1, 1, 200);
    await waitFor(() => host.getUniverse(1)[0] === 200, 5000, 'test channel wins');
    host.setChannel(1, 1, null);
    host.setBlackout(false);
    host.setGrandMaster(1);
    host.releaseAll(0);
    await waitFor(() => host.getUniverse(1)[0] === 0, 5000, 'release all');
  });

  it('reloads a program while running: new slot buffer, cue kept, programmer remapped by key', async () => {
    const { host, slotBuffers, playback } = setup();
    await host.start();
    host.loadProgram(program(slots(), [cuelist('L', [cue('c1', { 0: 0.5 })])]));
    host.go('L');
    host.setProgrammer(slotValues({ 2: 1 }), 0);
    await waitFor(() => host.getUniverse(2)[9] === 255, 5000, 'initial state');
    const firstView = host.getSlotValues();

    // New program: slots re-ordered, plus one more.
    host.loadProgram(
      program(
        [
          slot({ key: 'f2/Dimmer', universe: 2, address: 10 }),
          slot({ key: 'f1/Dimmer', address: 1 }),
          slot({ key: 'f3/Dimmer', address: 20 }),
        ],
        [cuelist('L', [cue('c1', { 1: 0.25, 2: 1 })])],
        { version: 2 },
      ),
    );
    await waitFor(() => slotBuffers.length === 2, 5000, 'second slot buffer');
    expect(slotBuffers).toEqual([3, 3]);
    await waitFor(() => host.getUniverse(1)[0] === 64, 5000, 'new targets');
    expect(host.getSlotValues()).not.toBe(firstView);
    expect(host.getUniverse(2)[9]).toBe(255); // programmer on f2 followed its slot
    expect(host.getUniverse(1)[19]).toBe(255);
    await waitFor(() => playback.at(-1)?.programVersion === 2, 5000, 'state for v2');
  });

  it('restores a cuelist straight onto a cue, without its fade', async () => {
    const { host, messages, playback } = setup();
    await host.start();
    const slow = { timing: { fadeSec: 30 } };
    host.loadProgram(
      program(slots(), [cuelist('L', [cue('c1', { 0: 0.2 }), cue('c2', { 0: 1 }, slow)])]),
    );
    host.restoreCuelist('L', 'c2', 1);
    await waitFor(() => host.getUniverse(1)[0] === 255, 5000, 'full at once');
    const levels = messages.flatMap((m) =>
      m.kind === 'memory-frame'
        ? m.universes.filter((u) => u.universe === 1).map((u) => u.data[0])
        : [],
    );
    expect(levels.every((level) => level === 0 || level === 255)).toBe(true);
    await waitFor(() => playback.at(-1)?.states[0]?.activeCueId === 'c2', 5000, 'state');
  });

  it('validates arguments and reports unknown cuelists without stopping', async () => {
    const { host, errors } = setup();
    await host.start();
    expect(() => host.setCuelistMaster('L', 2)).toThrow(RangeError);
    expect(() => host.jump('L', -1)).toThrow(RangeError);
    expect(() => host.release('L', -1)).toThrow(RangeError);
    expect(() => host.clearProgrammer(-1)).toThrow(RangeError);
    expect(() =>
      host.setProgrammer({ slots: new Int32Array(2), values: new Float32Array(1) }, 0),
    ).toThrow(RangeError);

    host.loadProgram(program(slots(), [cuelist('L', [cue('c1', { 0: 1 })])]));
    host.go('nope');
    await waitFor(() => errors.some((e) => /unknown cuelist nope/.test(e)), 5000, 'notice');
    expect(host.isRunning).toBe(true);
  });
});
