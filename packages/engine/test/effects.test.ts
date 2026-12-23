import { describe, expect, it } from 'vitest';
import { FxSet, TempoClock, remapEffect, validateEffect } from '../src/index.js';
import { createRig, cue, cuelist, effect, holdEffect, program, slot } from './program-helper.js';

/**
 * Effect playback and tempo on the virtual clock. `rig.step(ms)` runs one frame at that time; a
 * command is applied at the next frame's time (so `go` then `step(20)` starts an effect at 20 ms).
 * The rig's wall offset is 1_000_000, so epoch tap times are `1_000_000 + frameMs`.
 */

const near = (actual: number, expected: number, digits = 3): void => {
  expect(actual).toBeCloseTo(expected, digits);
};

const WALL = 1_000_000;

/** Slots: 0 f1 dimmer (ch1), 1 f2 dimmer (ch2), 2 f1 pan (ch3), 3 f1 red (ch4). */
function slots() {
  return [
    slot({ key: 'f1/Dimmer', address: 1 }),
    slot({ key: 'f2/Dimmer', address: 2 }),
    slot({ key: 'f1/Pan', address: 3, category: 'Position', intensity: false }),
    slot({ key: 'f1/ColorAdd_R', address: 4 }),
  ];
}

/** `0.5 - 0.5 cos(2 pi x)`: the sine generator. */
const sine = (cycles: number): number => 0.5 - 0.5 * Math.cos(2 * Math.PI * cycles);

function single(cues: ReturnType<typeof cue>[], options: Parameters<typeof cuelist>[2] = {}) {
  return createRig(1, program(slots(), [cuelist('L', cues, options)]));
}

describe('cue effects', () => {
  it('runs with the active cue, relative to the cue value', () => {
    const rig = single([
      cue('c1', { 0: 0.5 }, { effects: [effect('e', [0], { mode: 'relative', size: 0.4 })] }),
    ]);
    rig.step(0);
    near(rig.value(0), 0);
    rig.pb.go('L');
    rig.step(20); // the effect starts here, at cycle 0
    near(rig.value(0), 0.3); // 0.5 + 0.4 * (0 - 0.5)
    rig.step(270);
    near(rig.value(0), 0.5);
    rig.step(520);
    near(rig.value(0), 0.7);
    expect(rig.byte(1, 1)).toBe(178); // 0.7 in float32 rounds down
    rig.step(1020);
    near(rig.value(0), 0.3);
    rig.step(1520);
    near(rig.value(0), 0.7);
  });

  it('keeps the frame computing while an effect runs (always animating)', () => {
    const rig = single([cue('c1', { 0: 0.5 }, { effects: [effect('e', [0], { size: 0.2 })] })]);
    rig.pb.go('L');
    rig.run(1000, 20);
    expect(rig.pb.computedLastFrame).toBe(true);
    rig.run(2000, 20);
    expect(rig.pb.computedLastFrame).toBe(true);
  });

  it('applies absolute effects (offset + size * g) and clamps to 0..1', () => {
    const rig = single([
      cue(
        'c1',
        { 0: 0.9 },
        {
          effects: [
            effect('abs', [0], { mode: 'absolute', waveform: 3, size: 0.5, offset: 0.25 }),
            effect('big', [1], { mode: 'relative', waveform: 3, size: 4 }),
          ],
        },
      ),
    ]);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(0), 0.25); // sawUp g = 0
    rig.step(270);
    near(rig.value(0), 0.375); // g = 0.25 -> 0.25 + 0.5 * 0.25
    rig.step(520);
    near(rig.value(0), 0.5);
    // relative size 4 on an unclaimed intensity slot (underlying 0): 4 * (0.75 - 0.5) = 1
    rig.step(770);
    near(rig.value(1), 1);
    rig.step(1020); // g = 0 -> negative, clamps at 0
    near(rig.value(1), 0);
  });

  it('continues across GO when the effect id is the same: no phase reset', () => {
    const e = effect('e', [0], { size: 0.4 });
    const rig = single([
      cue('c1', { 0: 0.5 }, { effects: [e] }),
      cue('c2', { 0: 0.5 }, { effects: [e] }),
    ]);
    rig.pb.go('L');
    rig.step(20);
    rig.step(270); // quarter cycle
    rig.pb.go('L'); // -> c2 at 300
    rig.step(300);
    near(rig.value(0), 0.5 + 0.4 * (sine(0.28) - 0.5));
    rig.step(520);
    near(rig.value(0), 0.7); // exactly where it would be without the GO
    expect(rig.pb.cuelistEffectLevel('L', 'e')).toBe(1);
  });

  it('keeps the elapsed cycles when the continuing effect changes rate', () => {
    const rig = single([
      cue('c1', { 0: 0.5 }, { effects: [effect('e', [0], { size: 0.4 })] }),
      cue(
        'c2',
        { 0: 0.5 },
        { effects: [effect('e', [0], { size: 0.4, rate: { mode: 'hz', hz: 2 } })] },
      ),
    ]);
    rig.pb.go('L');
    rig.step(20);
    rig.pb.go('L');
    rig.step(270); // c2 starts: 0.25 cycles elapsed
    near(rig.value(0), 0.5);
    rig.step(395); // + 0.125 s at 2 Hz = 0.25 cycles -> 0.5 cycles
    near(rig.value(0), 0.7);
  });

  it('fades new effects in and removed ones out with the effect fade times', () => {
    const rig = single([
      cue('c1', { 0: 0 }, { effects: [holdEffect('e', [0], 1, { fadeInSec: 1, fadeOutSec: 2 })] }),
      cue('c2', { 0: 0 }),
    ]);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(0), 0);
    rig.step(520);
    near(rig.value(0), 0.5);
    near(rig.pb.cuelistEffectLevel('L', 'e') ?? -1, 0.5);
    rig.step(1020);
    near(rig.value(0), 1);
    rig.pb.go('L'); // c2 has no effect: fades out over 2 s from 1100
    rig.step(1100);
    rig.step(2100);
    near(rig.value(0), 0.5);
    rig.step(3100);
    near(rig.value(0), 0);
    expect(rig.pb.cuelistEffectLevel('L', 'e')).toBeNull();
    // ... and the last frame is computed (the output really went back to 0)
    expect(rig.byte(1, 1)).toBe(0);
    rig.step(3040);
    expect(rig.pb.computedLastFrame).toBe(false);
  });

  it("falls back to the cue's own fade timing when the effect has no fade times", () => {
    const rig = single([
      cue('c1', { 0: 0, 1: 0.2 }, { effects: [holdEffect('e', [0], 1)], timing: { fadeSec: 2 } }),
      cue('c2', { 0: 0, 1: 0.2 }, { timing: { fadeSec: 4 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000); // cue fade-in 2 s -> half
    near(rig.value(0), 0.5);
    rig.step(2000);
    near(rig.value(0), 1);
    rig.pb.go('L');
    rig.step(2020);
    rig.step(4020); // c2's fade-out is 4 s: half way
    near(rig.value(0), 0.5);
    rig.step(6020);
    near(rig.value(0), 0);
  });

  it('turns a fade-out around when the effect comes back', () => {
    const e = holdEffect('e', [0], 1, { fadeInSec: 1, fadeOutSec: 1 });
    const rig = single([
      cue('c1', { 0: 0 }, { effects: [e] }),
      cue('c2', { 0: 0 }),
      cue('c3', { 0: 0 }, { effects: [e] }),
    ]);
    rig.pb.go('L');
    rig.step(20);
    rig.step(1020); // level 1
    rig.pb.go('L');
    rig.step(1100); // c2: starts fading out from 1100
    rig.step(1600); // level 0.5
    near(rig.pb.cuelistEffectLevel('L', 'e') ?? -1, 0.5);
    rig.pb.go('L');
    rig.step(1700); // c3: level was 0.4, fades back in
    near(rig.pb.cuelistEffectLevel('L', 'e') ?? -1, 0.4);
    rig.step(2200); // 0.4 + 0.6 * 0.5
    near(rig.pb.cuelistEffectLevel('L', 'e') ?? -1, 0.7);
  });

  it('fades effects out with the release and stops them', () => {
    const rig = single([cue('c1', { 0: 0 }, { effects: [holdEffect('e', [0], 1)] })], {
      releaseTimeSec: 2,
    });
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(0), 1);
    rig.pb.release('L');
    rig.step(1000);
    rig.step(2000); // 1 s into a 2 s release
    near(rig.value(0), 0.5);
    rig.step(3000);
    near(rig.value(0), 0);
    expect(rig.state('L').activeCueIndex).toBe(-1);
    expect(rig.pb.cuelistEffectLevel('L', 'e')).toBeNull();
    rig.step(3020);
    expect(rig.pb.computedLastFrame).toBe(false);
    // a fresh GO starts the effect again from level 0 (fade-in 0: at once)
    rig.pb.go('L');
    rig.step(3040);
    near(rig.value(0), 1);
  });

  it('scales effect intensity by the cuelist master', () => {
    const rig = single([cue('c1', { 0: 0 }, { effects: [holdEffect('e', [0], 0.8)] })]);
    rig.pb.setCuelistMaster('L', 0.5);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(0), 0.4);
    rig.pb.setCuelistMaster('L', 1);
    rig.step(40);
    near(rig.value(0), 0.8);
    // relative: (base + delta) * master
    const rel = single([
      cue('c1', { 0: 0.5 }, { effects: [effect('e', [0], { size: 0.4, waveform: 3 })] }),
    ]);
    rel.pb.setCuelistMaster('L', 0.5);
    rel.pb.go('L');
    rel.step(20);
    rel.step(520); // g = 0.5 -> 0.5 + 0.4 * 0 = 0.5 -> * 0.5
    near(rel.value(0), 0.25);
  });

  it('drives slots the cuelist does not set and merges them with the lists below', () => {
    const rig = createRig(
      1,
      program(slots(), [
        cuelist('A', [cue('a1', { 0: 0.6 })]),
        cuelist('B', [cue('b1', { 2: 0.1 }, { effects: [holdEffect('e', [0, 3], 0.3)] })]),
      ]),
    );
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(20);
    near(rig.value(0), 0.6); // HTP: max(0.6, 0.3)
    near(rig.value(3), 0.3); // non-intensity slot of an effect only
    rig.pb.setCuelistMaster('A', 0.1);
    rig.step(40);
    near(rig.value(0), 0.3);
    // a brighter effect wins HTP
    const bright = createRig(
      1,
      program(slots(), [
        cuelist('A', [cue('a1', { 0: 0.6 })]),
        cuelist('B', [cue('b1', {}, { effects: [holdEffect('e', [0], 0.9)] })]),
      ]),
    );
    bright.pb.go('A');
    bright.pb.go('B');
    bright.step(20);
    near(bright.value(0), 0.9);
  });

  it('an effect on an LTP list replaces the lower value and a lower-priority list is not scaled', () => {
    const rig = createRig(
      1,
      program(slots(), [
        cuelist('A', [cue('a1', { 0: 0.6 })]),
        cuelist('B', [cue('b1', {}, { effects: [holdEffect('e', [0], 0.2)] })], {
          intensityMerge: 'LTP',
          priority: 1,
        }),
      ]),
    );
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(20);
    near(rig.value(0), 0.2);
  });

  it('stacks several effects on one slot in order', () => {
    const rig = single([
      cue(
        'c1',
        { 0: 0.5 },
        {
          effects: [
            effect('a', [0], { size: 0.2, waveform: 3 }), // relative saw
            holdEffect('b', [0], 0.4, { fadeInSec: 0 }), // absolute 0.4 replaces
          ],
        },
      ),
    ]);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(0), 0.4);
  });

  it('chase effects select per-entry step values', () => {
    const chase = effect('chase', [2, 3], {
      kind: 'chase',
      mode: 'absolute',
      steps: 2,
      stepValues: Float32Array.of(0.1, 0.9, 0.9, 0.1),
      duty: 1,
      phases: Float32Array.of(0, 0),
    });
    const rig = single([cue('c1', { 2: 0.5 }, { effects: [chase] })]);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(2), 0.1);
    near(rig.value(3), 0.9);
    rig.step(520); // second step
    near(rig.value(2), 0.9);
    near(rig.value(3), 0.1);
  });

  it('rejects an invalid effect when the program loads', () => {
    const bad = effect('bad', [99]);
    const rig = createRig(1);
    expect(() => {
      rig.pb.loadProgram(
        program(slots(), [cuelist('L', [cue('c1', { 0: 1 }, { effects: [bad] })])]),
      );
    }).toThrow(/slot index 99/);
    expect(() => {
      rig.pb.loadProgram(
        program(slots(), [
          cuelist('L', [cue('c1', { 0: 1 }, { effects: [effect('d', [0]), effect('d', [1])] })]),
        ]),
      );
    }).toThrow(/duplicate effect id/);
  });
});

describe('tempo', () => {
  const tempoFx = (multiplier: number) =>
    effect('t', [0], {
      mode: 'absolute',
      waveform: 3,
      rate: { mode: 'tempo', multiplier },
    });

  it('tempo-mode effects run at cycles per beat and follow setTempo without a jump', () => {
    const rig = single([cue('c1', { 0: 0 }, { effects: [tempoFx(1)] })]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(250); // 120 BPM: 0.5 s per beat -> half a beat
    near(rig.value(0), 0.5);
    expect(rig.pb.getTempo().bpm).toBe(120);
    rig.pb.setTempo(60);
    rig.step(260); // beats = 0.52 (setTempo applies from here)
    near(rig.value(0), 0.52);
    rig.step(760); // + 0.5 s at 60 BPM = 0.5 beat
    near(rig.value(0), 0.02);
    near(rig.pb.getTempo().beatPhase, 0.02);
    expect(rig.pb.getTempo().bpm).toBe(60);
  });

  it('applies the multiplier (double speed, half speed)', () => {
    const fast = single([cue('c1', { 0: 0 }, { effects: [tempoFx(2)] })]);
    fast.pb.go('L');
    fast.step(0);
    fast.step(125); // 0.25 beats * 2 = 0.5 cycles
    near(fast.value(0), 0.5);
    const slow = single([cue('c1', { 0: 0 }, { effects: [tempoFx(0.5)] })]);
    slow.pb.go('L');
    slow.step(0);
    slow.step(500); // 1 beat * 0.5
    near(slow.value(0), 0.5);
  });

  it('tempo effects stay on the beat grid regardless of when they start', () => {
    const rig = single([cue('c1', { 0: 0 }, { effects: [tempoFx(1)] })]);
    rig.step(0);
    rig.step(200); // beats 0.4
    rig.pb.go('L');
    rig.step(220); // started mid-beat: still beat-aligned (0.44), not phase 0
    near(rig.value(0), 0.44);
  });

  it('tap tempo averages the taps, re-anchors the beat and resets after a pause', () => {
    const rig = createRig(1, program(slots(), []));
    rig.step(0);
    const tap = (ms: number): void => {
      rig.pb.tapBeat(WALL + ms);
      rig.step(ms); // applied by the frame at the tap time
    };
    tap(100);
    expect(rig.pb.getTempo().bpm).toBe(120); // one tap: BPM untouched
    near(rig.pb.getTempo().beatPhase, 0); // the tap is a downbeat
    tap(500);
    tap(900);
    near(rig.pb.getTempo().bpm, 150, 3); // 400 ms intervals
    rig.step(1000);
    near(rig.pb.getTempo().beatPhase, 0.25, 3); // 100 ms after a tap at 150 BPM
    tap(1300); // a 400 ms tap keeps 150
    near(rig.pb.getTempo().bpm, 150, 3);
    // a 5 s pause starts a new sequence: the first tap keeps the BPM, the second sets it
    tap(6300);
    near(rig.pb.getTempo().bpm, 150, 3);
    tap(6900); // 600 ms -> 100 BPM
    near(rig.pb.getTempo().bpm, 100, 3);
  });

  it('only the last 8 taps are averaged', () => {
    const rig = createRig(1, program(slots(), []));
    rig.step(0);
    let t = 100;
    // 4 slow taps (1000 ms), then 8 fast ones (500 ms)
    for (let i = 0; i < 4; i++, t += 1000) {
      rig.pb.tapBeat(WALL + t);
      rig.step(t);
    }
    for (let i = 0; i < 9; i++, t += 500) {
      rig.pb.tapBeat(WALL + t);
      rig.step(t);
    }
    near(rig.pb.getTempo().bpm, 120, 3);
  });

  it('a tap without a time uses the frame time and a tap in the future is clamped', () => {
    const rig = createRig(1, program(slots(), []));
    rig.step(0);
    rig.pb.tapBeat();
    rig.step(100);
    rig.pb.tapBeat(); // 100 ms later
    rig.step(200);
    near(rig.pb.getTempo().bpm, 600, 2);
    const ahead = createRig(1, program(slots(), []));
    ahead.step(0);
    ahead.pb.tapBeat(WALL + 99999); // clock skew: clamped to now
    ahead.step(50);
    near(ahead.pb.getTempo().beatPhase, 0, 3);
  });

  it('reports the tempo in playback state at most every 100 ms while an effect runs', () => {
    const rig = single([cue('c1', { 0: 0 }, { effects: [tempoFx(1)] })]);
    rig.pb.go('L');
    rig.step(0);
    rig.run(1000, 20);
    // a report on the GO transition, then one per 100 ms
    expect(rig.tempos.length).toBeGreaterThanOrEqual(10);
    expect(rig.tempos.length).toBeLessThanOrEqual(12);
    expect(rig.tempos.every((t) => t.bpm === 120)).toBe(true);
    const phases = new Set(rig.tempos.map((t) => t.beatPhase.toFixed(3)));
    expect(phases.size).toBeGreaterThanOrEqual(5); // the beat phase advances between reports
    const before = rig.tempos.length;
    rig.pb.setTempo(100);
    rig.step(1020); // a tempo change is reported at once
    expect(rig.tempos.length).toBe(before + 1);
    expect(rig.tempos.at(-1)?.bpm).toBe(100);
  });

  it('setTempo clamps to 1..999 and ignores NaN', () => {
    const rig = createRig(1, program(slots(), []));
    rig.step(0);
    rig.pb.setTempo(5000);
    rig.step(20);
    expect(rig.pb.getTempo().bpm).toBe(999);
    rig.pb.setTempo(Number.NaN);
    rig.pb.setTempo(0);
    rig.step(40);
    expect(rig.pb.getTempo().bpm).toBe(1);
  });

  it('setTempo with a phase (restart) puts the beat counter on that phase', () => {
    const rig = createRig(1, program(slots(), []));
    rig.step(0);
    rig.pb.setTempo(90, 0.75);
    rig.step(20);
    near(rig.pb.getTempo().beatPhase, 0.75, 3);
    expect(rig.pb.getTempo().bpm).toBe(90);
  });
});

describe('programmer effects', () => {
  it('override the cuelist value and run in the programmer layer', () => {
    const rig = single([cue('c1', { 0: 0.2 })]);
    rig.pb.go('L');
    rig.pb.setProgrammerEffects([holdEffect('p', [0], 0.9)]);
    rig.step(20);
    near(rig.value(0), 0.9);
    rig.pb.setCuelistMaster('L', 0.1); // the cuelist master does not touch programmer effects
    rig.step(40);
    near(rig.value(0), 0.9);
    rig.pb.setProgrammerEffects([]);
    rig.step(60);
    near(rig.value(0), 0.02);
    expect(rig.pb.programmerEffectLevel('p')).toBeNull();
  });

  it('relative programmer effects ride on the programmer value', () => {
    const rig = single([cue('c1', { 0: 0.2 })]);
    rig.pb.go('L');
    rig.pb.setProgrammer({ slots: Int32Array.of(0), values: Float32Array.of(0.6) }, 0);
    rig.pb.setProgrammerEffects([effect('p', [0], { size: 0.2, waveform: 3 })]);
    rig.step(20);
    near(rig.value(0), 0.5);
    rig.step(520);
    near(rig.value(0), 0.6);
  });

  it('fade in, continue by id and fade out', () => {
    const e = holdEffect('p', [0], 1, { fadeInSec: 1, fadeOutSec: 1 });
    const rig = single([cue('c1', { 0: 0 })]);
    rig.pb.go('L');
    rig.pb.setProgrammerEffects([e]);
    rig.step(20);
    rig.step(520);
    near(rig.value(0), 0.5);
    rig.pb.setProgrammerEffects([e, holdEffect('q', [1], 0.5)]); // p continues, q is new
    rig.step(1020);
    near(rig.pb.programmerEffectLevel('p') ?? -1, 1);
    near(rig.value(1), 0.5);
    rig.pb.setProgrammerEffects([holdEffect('q', [1], 0.5)]); // p fades out over 1 s
    rig.step(1040);
    rig.step(1540);
    near(rig.value(0), 0.5);
    rig.step(2100);
    near(rig.value(0), 0);
    expect(rig.pb.programmerEffectLevel('p')).toBeNull();
  });

  it('are validated against the loaded program', () => {
    const rig = single([cue('c1', { 0: 0.2 })]);
    rig.pb.setProgrammerEffects([effect('bad', [42])]);
    rig.step(20);
    expect(rig.notices.some((m) => /slot index 42/.test(m))).toBe(true);
  });
});

describe('program reload', () => {
  it('keeps effect phase and fade state by effect id', () => {
    const e = effect('e', [0], { size: 0.4 });
    const build = (version: number) =>
      program(slots(), [cuelist('L', [cue('c1', { 0: 0.5 }, { effects: [e] })])], { version });
    const rig = createRig(1, build(1));
    rig.pb.go('L');
    rig.step(20);
    rig.step(270);
    rig.pb.loadProgram(build(2));
    rig.step(300);
    near(rig.value(0), 0.5 + 0.4 * (sine(0.28) - 0.5)); // same phase as before the load
    rig.step(520);
    near(rig.value(0), 0.7);
    expect(rig.pb.cuelistEffectLevel('L', 'e')).toBe(1);
  });

  it('drops effects the reloaded cue no longer has, and keeps a fade in progress', () => {
    const e = holdEffect('e', [0], 1, { fadeInSec: 1 });
    const rig = createRig(
      1,
      program(slots(), [cuelist('L', [cue('c1', { 0: 0 }, { effects: [e] })])]),
    );
    rig.pb.go('L');
    rig.step(20);
    rig.step(520); // half faded in
    rig.pb.loadProgram(
      program(slots(), [cuelist('L', [cue('c1', { 0: 0 }, { effects: [e] })])], { version: 2 }),
    );
    rig.step(540);
    near(rig.value(0), 0.52);
    rig.pb.loadProgram(program(slots(), [cuelist('L', [cue('c1', { 0: 0 })])], { version: 3 }));
    rig.step(560);
    near(rig.value(0), 0);
    expect(rig.pb.cuelistEffectLevel('L', 'e')).toBeNull();
  });

  it('remaps programmer effects by slot key when slots move', () => {
    const rig = single([cue('c1', { 0: 0.2 })]);
    rig.pb.setProgrammerEffects([holdEffect('p', [0, 1], 0.9)]);
    rig.step(20);
    near(rig.value(0), 0.9);
    // new program: f2/Dimmer first, f1/Dimmer second; f1/Pan removed
    const moved = [
      slot({ key: 'f2/Dimmer', address: 2 }),
      slot({ key: 'f1/Dimmer', address: 1 }),
      slot({ key: 'f1/ColorAdd_R', address: 4 }),
    ];
    rig.pb.loadProgram(program(moved, [cuelist('L', [cue('c1', { 1: 0.2 })])], { version: 2 }));
    rig.step(40);
    near(rig.value(0), 0.9);
    near(rig.value(1), 0.9);
    near(rig.value(2), 0);
    expect(rig.byte(1, 1)).toBe(229); // 0.9 in float32
    expect(rig.byte(1, 2)).toBe(229);
  });
});

describe('restore (worker restart)', () => {
  it('programmer effects start at full level at once and tempo resumes with its phase', () => {
    const rig = createRig(1, program(slots(), []));
    rig.pb.setTempo(90, 0.25);
    rig.pb.setProgrammerEffects([holdEffect('p', [0], 0.7, { fadeInSec: 5 })], true);
    rig.step(0);
    near(rig.value(0), 0.7);
    near(rig.pb.getTempo().beatPhase, 0.25);
    expect(rig.pb.getTempo().bpm).toBe(90);
  });

  it('a restored cuelist runs its active cue effects at full level', () => {
    const rig = createRig(
      1,
      program(slots(), [
        cuelist('L', [
          cue('c1', { 0: 0 }),
          cue('c2', { 0: 0 }, { effects: [holdEffect('e', [0], 0.6, { fadeInSec: 9 })] }),
        ]),
      ]),
    );
    rig.pb.restoreCuelist({ cuelistId: 'L', cueId: 'c2', cueIndex: 1 });
    rig.step(0);
    near(rig.value(0), 0.6);
  });
});

describe('FxSet', () => {
  it('start, continue, stop and die', () => {
    const set = new FxSet(['a', 'b']);
    const a = set.get('a')!;
    const e = effect('a', [0]);
    set.beginSync();
    set.begin(a, e, 0, 1000, false, 0);
    expect(set.aliveCount).toBe(1);
    set.advance(500);
    near(a.level, 0.5);
    set.beginSync();
    set.endSync(500, () => 1000); // not begun again -> fades out from 0.5
    set.advance(1000);
    near(a.level, 0.25);
    expect(set.advance(1500)).toBe(1);
    expect(set.aliveCount).toBe(0);
    expect(set.get('zzz')).toBeNull();
  });
});

describe('TempoClock', () => {
  it('integrates beats and keeps them continuous across BPM changes', () => {
    const clock = new TempoClock();
    clock.advance(0);
    clock.advance(1000);
    near(clock.beats, 2);
    clock.setBpm(60);
    clock.advance(2000);
    near(clock.beats, 3);
    near(clock.beatPhase, 0);
  });
});

describe('effect helpers', () => {
  it('validateEffect accepts good effects and names the problem otherwise', () => {
    expect(() => {
      validateEffect(effect('ok', [0, 1]), 2, 'x');
    }).not.toThrow();
    expect(() => {
      validateEffect(effect('b', [2]), 2, 'x');
    }).toThrow(/slot index 2/);
    expect(() => {
      validateEffect(effect('b', [0], { window: 0, waitLow: new Uint8Array(1) }), 2, 'x');
    }).toThrow(/window must be in/);
    expect(() => {
      validateEffect(effect('b', [0], { window: 0.5 }), 2, 'x');
    }).toThrow(/window needs waitLow/);
    expect(() => {
      validateEffect(effect('b', [0], { rate: { mode: 'hz', hz: 0 } }), 2, 'x');
    }).toThrow(/hz must be positive/);
    expect(() => {
      validateEffect(
        effect('b', [0], { kind: 'chase', steps: 3, stepValues: new Float32Array(2) }),
        2,
        'x',
      );
    }).toThrow(/stepValues/);
  });

  it('remapEffect drops gone slots with their phase and chase rows', () => {
    const fx = effect('c', [0, 1, 2], {
      kind: 'chase',
      steps: 2,
      stepValues: Float32Array.of(1, 2, 3, 4, 5, 6),
      phases: Float32Array.of(0.1, 0.2, 0.3),
      roles: Uint8Array.of(0, 1, 2),
    });
    expect(remapEffect(fx, (s) => s)).toBe(fx);
    const turns = effect('turns', [0, 1, 2], { window: 0.5, waitLow: Uint8Array.of(1, 0, 1) });
    const kept = remapEffect(turns, (s) => (s === 1 ? -1 : s));
    expect(kept.window).toBe(0.5);
    expect([...kept.waitLow!]).toEqual([1, 1]);
    const out = remapEffect(fx, (s) => (s === 1 ? -1 : s + 10));
    expect(Array.from(out.slots)).toEqual([10, 12]);
    expect(Array.from(out.stepValues)).toEqual([1, 2, 5, 6]);
    near(out.phases[1] as number, 0.3);
    expect(Array.from(out.roles)).toEqual([0, 2]);
  });
});
