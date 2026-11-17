import { afterEach, describe, expect, it } from 'vitest';
import type {
  CuelistRuntimeState,
  EngineHost,
  FaultKind,
  ReadonlyUint8Array,
  RestartEvent,
} from '../src/index.js';
import { createMemoryHost, waitFor } from './helpers.js';
import { cue, cuelist, program, slot, slotValues } from './program-helper.js';

const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
});

async function crashAndRecover(kind: FaultKind, watchdogTimeoutMs: number) {
  let holdCalls = 0;
  let heldFrame: ReadonlyUint8Array | undefined;
  let heldDuringDowntime = false;
  const { host } = createMemoryHost({
    universeCount: 3,
    watchdogTimeoutMs,
    onHoldFrame: (universes) => {
      holdCalls++;
      heldFrame = universes[1];
      heldDuringDowntime = heldFrame?.[4] === 77;
    },
  });
  hosts.push(host);
  const restarts: RestartEvent[] = [];
  const errors: string[] = [];
  const states: CuelistRuntimeState[][] = [];
  host.on('playback', (e) => states.push(e.states));
  host.on('restart', (e) => restarts.push(e));
  host.on('error', (e) => errors.push(e.message));

  await host.start();
  // State that must survive the restart: a test channel, an intensity mask, GM and blackout.
  host.setChannel(2, 5, 77);
  host.loadProgram(
    program(
      [
        slot({ key: 'f/Dimmer', address: 10 }),
        slot({ key: 'f/Pan', address: 20, intensity: false }),
      ],
      [
        cuelist('L', [cue('c1', { 0: 0.2, 1: 0.1 }), cue('c2', { 0: 1, 1: 0.5 })]),
        cuelist('M', [cue('m1', { 0: 0.4 })]),
      ],
    ),
  );
  host.go('L');
  host.go('L');
  host.go('M');
  host.setCuelistMaster('M', 0);
  host.setGrandMaster(0.5);
  host.setProgrammer(slotValues({ 1: 1 }), 0);
  await waitFor(
    () => host.getUniverse(2)[4] === 77 && host.getUniverse(1)[9] === 128,
    5000,
    'state',
  );
  await waitFor(
    () => states.at(-1)?.some((s) => s.cuelistId === 'L' && s.activeCueId === 'c2') === true,
    5000,
    'cuelist state report',
  );
  const framesBefore = host.frameCount;

  host.injectFault(kind);
  await waitFor(() => restarts.length > 0, 10_000, 'restart event');
  return {
    host,
    restarts,
    errors,
    states,
    framesBefore,
    holdCalls: () => holdCalls,
    heldDuringDowntime,
  };
}

describe('Watchdog', () => {
  it('restarts a worker that exits, restoring state and holding the last frame', async () => {
    const r = await crashAndRecover('exit', 1000);
    const { host } = r;
    expect(host.restarts).toBe(1);
    expect(r.restarts[0]?.restarts).toBe(1);
    expect(r.restarts[0]?.reason).toMatch(/exited/);
    expect(r.errors.some((m) => /exited/.test(m))).toBe(true);

    // The last frame was held (never cleared) and the hold hook was called while down.
    expect(r.holdCalls()).toBeGreaterThanOrEqual(1);
    expect(r.heldDuringDowntime).toBe(true);

    // Frames resume on the new worker, with the mirrored state re-applied.
    await host.waitForFrames(3);
    expect(host.frameCount).toBeGreaterThan(r.framesBefore);
    expect(host.isRunning).toBe(true);
    expect(host.getUniverse(2)[4]).toBe(77);
    // Program, active cue (c2 = 1.0), Grand Master 0.5 and the programmer (pan 1.0) survived.
    expect(host.getUniverse(1)[9]).toBe(128);
    expect(host.getUniverse(1)[19]).toBe(255);
    await waitFor(
      () => r.states.at(-1)?.some((s) => s.cuelistId === 'L' && s.activeCueId === 'c2') === true,
      5000,
      'resumed cuelist state',
    );
    const resumed = r.states.at(-1)?.find((s) => s.cuelistId === 'M');
    expect(resumed?.master).toBe(0); // cuelist master mirrored
    const slots = host.getSlotValues();
    expect(slots?.[0]).toBeCloseTo(0.5); // c2 dimmer 1.0 x GM 0.5 (cuelist M at master 0)
    expect(host.stats().restarts).toBe(1);

    // And the new worker still takes commands.
    host.setChannel(3, 512, 9);
    await waitFor(() => host.getUniverse(3)[511] === 9, 5000, 'command after restart');
  });

  it('restarts a worker that throws an uncaught exception', async () => {
    const r = await crashAndRecover('throw', 1000);
    expect(r.host.restarts).toBe(1);
    expect(r.errors.some((m) => /injected worker fault/.test(m))).toBe(true);
    await r.host.waitForFrames(2);
    expect(r.host.getUniverse(2)[4]).toBe(77);
  });

  it('detects a stalled (hung) worker through the frame counter and replaces it', async () => {
    const t0 = performance.now();
    const r = await crashAndRecover('stall', 250);
    const recoveryMs = performance.now() - t0;
    expect(r.restarts[0]?.reason).toMatch(/stalled/);
    expect(r.host.restarts).toBe(1);
    expect(r.holdCalls()).toBeGreaterThanOrEqual(1);
    expect(recoveryMs).toBeLessThan(5000);
    await r.host.waitForFrames(2);
    expect(r.host.getUniverse(2)[4]).toBe(77);
  });

  it('keeps calling onHoldFrame periodically while the engine is down, then stops', async () => {
    let calls = 0;
    const { host } = createMemoryHost({
      universeCount: 1,
      watchdogTimeoutMs: 200,
      holdFrameIntervalMs: 10,
      onHoldFrame: () => calls++,
    });
    hosts.push(host);
    await host.start();
    host.injectFault('stall'); // detected after ~200 ms; the replacement then takes a while
    await waitFor(() => host.restarts === 1, 5000, 'failure detected');
    await waitFor(() => host.isRunning, 5000, 'recovery');
    const atRecovery = calls;
    expect(atRecovery).toBeGreaterThanOrEqual(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(atRecovery); // no hold frames while healthy
  });

  it('stops cleanly even right after a crash', async () => {
    const { host } = createMemoryHost({ universeCount: 1, watchdogTimeoutMs: 200 });
    hosts.push(host);
    await host.start();
    host.injectFault('exit');
    await host.stop();
    expect(host.isRunning).toBe(false);
  });
});
