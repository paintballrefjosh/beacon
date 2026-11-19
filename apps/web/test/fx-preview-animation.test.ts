import { effectEntryValue, newId } from '@beacon/core';
import type { EffectInstance, FixtureId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { toProgramEffect } from '../src/api/effects-contract.js';
import type { SerializedProgramEffect } from '../src/api/effects-contract.js';
import { TempoClock } from '../src/api/tempo.js';
import { ManualFrameClock } from '../src/lib/frame-clock.js';
import { cueEffectRows } from '../src/lib/fx-resolve.js';
import type { FxCue } from '../src/lib/fx-resolve.js';
import {
  FxPreviewAnimator,
  animateVisuals,
  animatedEffects,
  linearToSrgb,
  srgbToLinear,
} from '../src/lib/plan/fx-preview.js';
import { FixtureLookStore } from '../src/lib/plan/look-store.js';
import type { VisualInput } from '../src/lib/plan/visual.js';

const A = 'fixture-a';
const B = 'fixture-b';

const visual = (id: string, extra: Partial<VisualInput> = {}): VisualInput => ({
  fixtureId: id as FixtureId,
  intensity: 1,
  color: { r: 1, g: 1, b: 1 },
  ...extra,
});

/** A two-fixture red/blue chase, half a cycle apart, on ColorAdd_R / ColorAdd_B (absolute). */
function chase(): SerializedProgramEffect {
  const keys = [`${A}/ColorAdd_R`, `${A}/ColorAdd_B`, `${B}/ColorAdd_R`, `${B}/ColorAdd_B`];
  return {
    id: 'chase',
    kind: 'chase',
    waveform: 0,
    shape: 0,
    rate: { mode: 'tempo', multiplier: 1 },
    size: 1,
    offset: 0,
    mode: 'absolute',
    duty: 0.5,
    fadeInSec: 0,
    fadeOutSec: 0,
    slots: [0, 1, 2, 3],
    phases: [0, 0, 0.5, 0.5],
    roles: [0, 0, 0, 0],
    steps: 2,
    // Entry order r (A), b (A), r (B), b (B): step 0 is red, step 1 is blue.
    stepValues: [1, 0, 0, 1, 1, 0, 0, 1],
    stepFade: 0,
    slotKeys: keys,
  };
}

/** A relative dimmer pulse on fixture A. */
function pulse(): SerializedProgramEffect {
  return {
    id: 'pulse',
    kind: 'waveform',
    waveform: 0,
    shape: 0,
    rate: { mode: 'hz', hz: 1 },
    size: 0.5,
    offset: 0,
    mode: 'relative',
    duty: 0.5,
    fadeInSec: 0,
    fadeOutSec: 0,
    slots: [0],
    phases: [0],
    roles: [0],
    steps: 0,
    stepValues: [],
    stepFade: 0,
    slotKeys: [`${A}/Dimmer`],
  };
}

/** The red channel (0..1) of a look's `#rrggbb`. */
const redOf = (hex: string | undefined): number =>
  parseInt((hex ?? '#000000').slice(1, 3), 16) / 255;

/** The chase with every step held solid (no dark gap), as the editor's default builds it. */
const solid = (): SerializedProgramEffect => ({ ...chase(), duty: 1 });

describe('animateVisuals', () => {
  it('only touches the fixtures the effects drive', () => {
    const out = animateVisuals({
      visuals: [visual(A), visual('other')],
      slotValues: {},
      effects: animatedEffects([chase()]),
      timeSec: 0,
      beats: 0.1,
    });
    expect(out.map((v) => v.fixtureId)).toEqual([A]);
  });

  it('plays a chase on the beat: the colour of each fixture follows its phase', () => {
    const effects = animatedEffects([solid()]);
    const at = (beats: number) =>
      animateVisuals({
        visuals: [visual(A), visual(B)],
        slotValues: {},
        effects,
        timeSec: 0,
        beats,
      });
    // First half of the cycle: A is on its red step; in the second half, on its blue one.
    const early = at(0.1).find((v) => v.fixtureId === A);
    expect(early?.color.r).toBeGreaterThan(0.95);
    expect(early?.color.b).toBeLessThan(0.05);
    const late = at(0.6).find((v) => v.fixtureId === A);
    expect(late?.color.r).toBeLessThan(0.05);
    expect(late?.color.b).toBeGreaterThan(0.95);
  });

  it('evaluates exactly the shared evaluator and converts to sRGB', () => {
    const wire = pulse();
    const fx = toProgramEffect(wire);
    // A relative pulse over the previewed slot value (0.4).
    const out = animateVisuals({
      visuals: [visual(A, { intensity: 0.4 })],
      slotValues: { [`${A}/Dimmer`]: 0.4 },
      effects: animatedEffects([wire]),
      timeSec: 0.25,
      beats: 0,
    });
    const cycles = 0.25; // 1 Hz
    expect(out[0]?.intensity).toBeCloseTo(
      Math.min(1, Math.max(0, effectEntryValue(fx, 0, cycles, 0.4))),
      6,
    );
    expect(srgbToLinear(linearToSrgb(0.3))).toBeCloseTo(0.3, 6);
  });

  it('changes over time', () => {
    const effects = animatedEffects([pulse()]);
    const sample = (timeSec: number) =>
      animateVisuals({
        visuals: [visual(A, { intensity: 0.5 })],
        slotValues: { [`${A}/Dimmer`]: 0.5 },
        effects,
        timeSec,
        beats: 0,
      })[0]?.intensity;
    // A sine is at its peak half a cycle (0.5 s at 1 Hz) after its trough.
    expect(sample(0.5)).not.toBeCloseTo(sample(0) as number, 3);
  });
});

describe('FxPreviewAnimator', () => {
  function setup(beatReady = true) {
    const store = new FixtureLookStore();
    store.applyEvent({ programVersion: 1, full: true, fixtures: [visual(A), visual(B)] });
    const frames = new ManualFrameClock();
    const beat = new TempoClock();
    if (beatReady) beat.update({ bpm: 120, beatPhase: 0, at: 0 });
    return { store, frames, beat, animator: new FxPreviewAnimator(store, beat, frames) };
  }

  it('animates the loaded fixtures one frame at a time', () => {
    const { store, frames, animator } = setup();
    animator.load(
      [visual(A), visual(B)],
      {},
      animatedEffects([{ ...solid(), phases: [0, 0, 0, 0] }]),
    );
    expect(animator.running).toBe(true);
    const seen: number[] = [];
    const red = () => redOf(store.get(A)?.hex);
    for (let i = 0; i < 4; i++) {
      seen.push(red());
      frames.tick(250); // 120 BPM: half a beat per tick, the chase has 2 steps per beat.
    }
    // Red, blue, red, blue ... the colour changed on the beat.
    expect(new Set(seen.map((r) => Math.round(r))).size).toBe(2);
    expect(animator.frames).toBeGreaterThan(3);
  });

  it('follows the tempo clock', () => {
    const { store, frames, beat, animator } = setup();
    animator.load([visual(A)], {}, animatedEffects([solid()]));
    frames.tick(100); // 0.2 beats: step 0
    expect(redOf(store.get(A)?.hex)).toBeGreaterThan(0.9);
    // The server says we are half a beat later than predicted: the chase jumps with it.
    beat.update({ bpm: 120, beatPhase: 0.7, at: frames.time });
    frames.tick(16);
    expect(redOf(store.get(A)?.hex)).toBeLessThan(0.1);
  });

  it('does not run without effects and stops on request', () => {
    const { frames, animator } = setup();
    animator.load([visual(A)], {}, []);
    expect(animator.running).toBe(false);
    expect(frames.pending).toBe(0);
    animator.load([visual(A)], {}, animatedEffects([pulse()]));
    expect(frames.pending).toBe(1);
    animator.stop();
    expect(animator.running).toBe(false);
    expect(frames.pending).toBe(0);
  });

  it('runs on a default tempo before the first tempo reading', () => {
    const { store, frames, animator } = setup(false);
    animator.load([visual(A)], {}, animatedEffects([solid()]));
    const first = redOf(store.get(A)?.hex);
    frames.tick(400); // 0.8 beats at the fallback 120 BPM: step 1
    expect(Math.round(redOf(store.get(A)?.hex))).not.toBe(Math.round(first));
  });
});

describe('cueEffectRows', () => {
  const fx = (id: string): EffectInstance =>
    ({
      id,
      name: id,
      targets: { fixtureIds: [newId<FixtureId>()] },
      kind: 'waveform',
      attributes: 'Intensity',
      waveform: 'sine',
      rate: { mode: 'tempo', multiplier: 1 },
      size: 1,
      offset: 0,
      mode: 'absolute',
      phase: { start: 0, spreadDeg: 0 },
      grouping: { blocks: 1, wings: 1, direction: 'forward' },
    }) as EffectInstance;
  const cue = (
    id: string,
    mode: FxCue['mode'],
    effects: EffectInstance[],
    stopEffects: string[] = [],
  ): FxCue & { stopEffects: string[] } => ({ id, number: id, mode, effects, stopEffects });
  const states = (cues: FxCue[], id: string) =>
    cueEffectRows(cues, id).map((row) => `${row.effect.id}:${row.state}`);

  it('carries tracked effects and drops them when the cue stops them', () => {
    const cues = [
      cue('1', 'tracking', [fx('a')]),
      cue('2', 'tracking', [fx('b')]),
      cue('3', 'tracking', [], ['a']),
      cue('4', 'tracking', [fx('c')]),
    ];
    expect(states(cues, '1')).toEqual(['a:recorded']);
    expect(states(cues, '2')).toEqual(['a:tracked', 'b:recorded']);
    expect(states(cues, '3')).toEqual(['b:tracked', 'a:stopped']);
    expect(states(cues, '4')).toEqual(['b:tracked', 'c:recorded']);
  });

  it('stops before the cue adds its own: a cue can restart a stopped effect', () => {
    const cues = [cue('1', 'tracking', [fx('a')]), cue('2', 'tracking', [fx('a')], ['a'])];
    expect(states(cues, '2')).toEqual(['a:recorded', 'a:stopped']);
  });

  it('a blocked cue runs only its own effects and ignores stops', () => {
    const cues = [cue('1', 'tracking', [fx('a')]), cue('2', 'blocked', [fx('b')], ['a'])];
    expect(states(cues, '2')).toEqual(['b:recorded']);
  });

  it('returns nothing for an unknown cue', () => {
    expect(cueEffectRows([], 'x')).toEqual([]);
  });
});
