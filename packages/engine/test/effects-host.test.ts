import { afterEach, describe, expect, it } from 'vitest';
import type { EngineHost, MemorySinkMessage, PlaybackEvent, RestartEvent } from '../src/index.js';
import { createMemoryHost, waitFor } from './helpers.js';
import { cue, cuelist, effect, holdEffect, program, slot } from './program-helper.js';

/** Effects and tempo through EngineHost, the worker thread and the MemorySink. */

const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
});

/** 0 f1 dimmer (u1 ch1), 1 f1 pan (u1 ch2), 2 f2 dimmer (u1 ch3), 3 f3 dimmer (u2 ch1). */
const slots = () => [
  slot({ key: 'f1/Dimmer', address: 1 }),
  slot({ key: 'f1/Pan', address: 2, intensity: false, category: 'Position' }),
  slot({ key: 'f2/Dimmer', address: 3 }),
  slot({ key: 'f3/Dimmer', universe: 2, address: 1 }),
];

function setup(watchdogTimeoutMs = 1000) {
  const made = createMemoryHost({ universeCount: 2, watchdogTimeoutMs });
  hosts.push(made.host);
  const playback: PlaybackEvent[] = [];
  const restarts: RestartEvent[] = [];
  made.host.on('playback', (e) => playback.push(e));
  made.host.on('restart', (e) => restarts.push(e));
  return { ...made, playback, restarts };
}

const frameHas = (m: MemorySinkMessage, universe: number, index: number, value: number): boolean =>
  m.kind === 'memory-frame' &&
  m.universes.some((u) => u.universe === universe && u.data[index] === value);

describe('EngineHost effects and tempo (worker + MemorySink)', () => {
  it('runs cue effects and programmer effects, scaled and merged like values', async () => {
    const { host, messages, playback } = setup();
    await host.start();
    host.loadProgram(
      program(slots(), [
        cuelist('L', [
          cue('c1', { 0: 0.2 }, { effects: [holdEffect('fx', [0, 1], 0.5, { fadeInSec: 0 })] }),
        ]),
      ]),
    );
    host.setCuelistMaster('L', 0.5);
    host.go('L');
    // cue effect: dimmer 0.5 x master 0.5 = 0.25 -> 64; pan (not intensity) 0.5 -> 128
    await waitFor(
      () => messages.some((m) => frameHas(m, 1, 0, 64) && frameHas(m, 1, 1, 128)),
      5000,
      'cue effect output',
    );

    // programmer effect on another slot (u2 ch1), absolute 1.0
    host.setProgrammerEffects([holdEffect('p', [3], 1)]);
    await waitFor(() => host.getUniverse(2)[0] === 255, 5000, 'programmer effect output');
    expect(host.getSlotValues()?.[3]).toBeCloseTo(1);

    host.setProgrammerEffects([]);
    await waitFor(() => host.getUniverse(2)[0] === 0, 5000, 'programmer effect removed');

    // Tempo: host API, reported in playback events.
    host.setTempo(90);
    await waitFor(() => playback.at(-1)?.tempo.bpm === 90, 5000, 'tempo report');
    expect(host.getTempo().bpm).toBe(90);
    expect(() => {
      host.setTempo(0);
    }).toThrow(RangeError);
  });

  it('tap tempo through the host sets the BPM and re-anchors the beat', async () => {
    const { host, playback } = setup();
    await host.start();
    host.loadProgram(program(slots(), [cuelist('L', [cue('c1', { 0: 1 })])]));
    await host.waitForFrames(2);
    const now = Date.now();
    host.tap(now);
    host.tap(now + 500);
    host.tap(now + 1000);
    await waitFor(
      () => Math.abs((playback.at(-1)?.tempo.bpm ?? 0) - 120) < 0.5,
      5000,
      'tapped bpm',
    );
    // Beat phase stays in 0..1 and is reported.
    const phase = playback.at(-1)?.tempo.beatPhase ?? -1;
    expect(phase).toBeGreaterThanOrEqual(0);
    expect(phase).toBeLessThan(1);
  });

  it('tempo-mode effects follow setTempo', async () => {
    const { host } = setup();
    await host.start();
    // saw at one cycle per beat on u1 ch1: at 60 BPM a beat takes a second
    host.loadProgram(
      program(slots(), [
        cuelist('L', [
          cue(
            'c1',
            { 0: 0 },
            {
              effects: [
                effect('t', [0], {
                  mode: 'absolute',
                  waveform: 3,
                  rate: { mode: 'tempo', multiplier: 1 },
                }),
              ],
            },
          ),
        ]),
      ]),
    );
    host.setTempo(60);
    host.go('L');
    // sample the ramp twice 250 ms apart: ~64 steps of 255 at 60 BPM
    await waitFor(() => host.getSlotValues() !== null, 5000, 'slot buffer');
    await host.waitForFrames(3);
    const a = host.getSlotValues()?.[0] ?? 0;
    await new Promise((r) => setTimeout(r, 250));
    const b = host.getSlotValues()?.[0] ?? 0;
    const delta = (((b - a) % 1) + 1) % 1; // the ramp may wrap
    expect(delta).toBeGreaterThan(0.15);
    expect(delta).toBeLessThan(0.35);
  });

  it('a restarted worker resumes tempo, the cue effect and programmer effects', async () => {
    const { host, restarts, playback } = setup(250);
    await host.start();
    host.loadProgram(
      program(slots(), [
        cuelist('L', [cue('c1', { 0: 0 }, { effects: [holdEffect('fx', [0], 0.6)] })]),
      ]),
    );
    host.setTempo(77);
    host.setProgrammerEffects([holdEffect('p', [3], 0.8, { fadeInSec: 0 })]);
    host.go('L');
    await waitFor(
      () => host.getUniverse(1)[0] === 153 && host.getUniverse(2)[0] === 204,
      5000,
      'effects running',
    );
    await waitFor(
      () => playback.at(-1)?.states.some((s) => s.activeCueId === 'c1') === true,
      5000,
      'cuelist state report',
    );

    host.injectFault('throw');
    await waitFor(() => restarts.length > 0, 10_000, 'restart');
    await host.waitForFrames(3);
    await waitFor(
      () => host.getUniverse(1)[0] === 153 && host.getUniverse(2)[0] === 204,
      5000,
      'effects resumed',
    );
    await waitFor(() => playback.at(-1)?.tempo.bpm === 77, 5000, 'tempo resumed');
  });

  it('keeps programmer effects across a program load (remapped by slot key)', async () => {
    const { host } = setup();
    await host.start();
    host.loadProgram(program(slots(), [cuelist('L', [cue('c1', { 2: 0.1 })])]));
    host.setProgrammerEffects([holdEffect('p', [3], 0.4)]);
    await waitFor(() => host.getUniverse(2)[0] === 102, 5000, 'programmer effect');
    // f3/Dimmer moves from slot 3 to slot 0
    const moved = [
      slot({ key: 'f3/Dimmer', universe: 2, address: 1 }),
      slot({ key: 'f1/Dimmer', address: 1 }),
    ];
    host.loadProgram(program(moved, [cuelist('L', [cue('c1', { 1: 0.1 })])], { version: 2 }));
    await host.waitForFrames(3);
    await waitFor(() => host.getUniverse(2)[0] === 102, 5000, 'effect after reload');
    // a restart now would resend the remapped mirror: just check it is valid
    expect(() => {
      host.setProgrammerEffects([holdEffect('p', [0], 0.4)]);
    }).not.toThrow();
    expect(() => {
      host.setProgrammerEffects([holdEffect('p', [9], 0.4)]);
    }).toThrow(/slot index 9/);
  });
});
