import { describe, expect, it } from 'vitest';
import type { ProgramCue, ProgramCuelist } from '@beacon/core';
import { createRig, cue, cuelist, effect, program, slot } from './program-helper.js';

/** Where effects count from (SPEC §6): the cuelist start, the shared beat, or a restarting cue. */

const WALL = 1_000_000;
const slots = [slot({ key: 'f1/Dimmer', address: 1 }), slot({ key: 'f2/Dimmer', address: 2 })];
const sine = (cycles: number): number => 0.5 - 0.5 * Math.cos(2 * Math.PI * cycles);
const near = (actual: number, expected: number) => expect(actual).toBeCloseTo(expected, 3);

const one = effect('one', [0], { mode: 'absolute' });
const two = effect('two', [1], { mode: 'absolute' });
const beat = effect('beat', [0], { mode: 'absolute', rate: { mode: 'tempo', multiplier: 1 } });

function cues(second: Partial<ProgramCue> = {}): ProgramCue[] {
  return [
    cue('c1', { 0: 1, 1: 1 }, { effects: [one] }),
    cue('c2', { 0: 1, 1: 1 }, { effects: [one, two], ...second }),
  ];
}

function rigOf(list: ProgramCue[], effectSync: ProgramCuelist['effectSync']) {
  return createRig(1, program(slots, [cuelist('L', list, { effectSync })]));
}

describe('effects synced to the cuelist start', () => {
  it('puts an effect added by a later cue on the same cycle as the first ones', () => {
    const rig = rigOf(cues(), 'cuelist');
    rig.pb.go('L');
    rig.step(20);
    rig.step(700);
    rig.pb.go('L');
    rig.step(720);
    near(rig.value(1), sine(0.7));
    near(rig.value(1), rig.value(0));
  });

  it('counts tempo effects from the GO, not from the shared beat', () => {
    const rig = rigOf([cue('c1', { 0: 1 }, { effects: [beat] })], 'cuelist');
    rig.step(0);
    rig.step(130); // 120 BPM: a quarter of a beat in
    rig.pb.go('L');
    rig.step(260);
    near(rig.value(0), 0);
    rig.step(385); // a quarter of a beat later
    near(rig.value(0), sine(0.25));
  });

  it('counts a new speed from the start too, so it stays with the other effects', () => {
    const fast = effect('one', [0], { mode: 'absolute', rate: { mode: 'hz', hz: 2 } });
    const rig = rigOf(
      [cue('c1', { 0: 1 }, { effects: [one] }), cue('c2', { 0: 1 }, { effects: [fast] })],
      'cuelist',
    );
    rig.pb.go('L');
    rig.step(20);
    rig.step(700);
    rig.pb.go('L');
    rig.step(720);
    near(rig.value(0), sine(1.4)); // 0.7 s at 2 Hz since the start
  });

  it('starts counting again after a release', () => {
    const rig = rigOf(cues(), 'cuelist');
    rig.pb.go('L');
    rig.step(20);
    rig.pb.release('L', 0);
    rig.step(300);
    rig.pb.go('L');
    rig.step(700);
    near(rig.value(0), 0);
  });

  it('puts a tap on the downbeat of synced tempo effects', () => {
    const rig = rigOf([cue('c1', { 0: 1 }, { effects: [beat] })], 'cuelist');
    rig.step(0);
    rig.step(130);
    rig.pb.go('L');
    rig.step(260);
    rig.pb.tapBeat(WALL + 1000);
    rig.step(1000);
    near(rig.value(0), 0);
  });

  it('keeps the count through a program reload', () => {
    const rig = rigOf(cues(), 'cuelist');
    rig.pb.go('L');
    rig.step(20);
    rig.step(300);
    rig.pb.loadProgram(program(slots, [cuelist('L', cues(), { effectSync: 'cuelist' })]));
    rig.step(520);
    near(rig.value(0), sine(0.5));
  });
});

describe('effects on the shared beat', () => {
  it('starts a later effect at its own cue', () => {
    const rig = rigOf(cues(), 'tempo');
    rig.pb.go('L');
    rig.step(20);
    rig.step(700);
    rig.pb.go('L');
    rig.step(720);
    near(rig.value(1), 0);
    near(rig.value(0), sine(0.7));
  });

  it('keeps tempo effects on the global beat', () => {
    const rig = rigOf([cue('c1', { 0: 1 }, { effects: [beat] })], 'tempo');
    rig.step(0);
    rig.step(130);
    rig.pb.go('L');
    rig.step(260);
    near(rig.value(0), sine(0.52));
  });
});

describe('a cue that restarts its effects', () => {
  for (const sync of ['cuelist', 'tempo'] as const) {
    it(`starts running effects again (${sync} sync)`, () => {
      const rig = rigOf(cues({ restartEffects: true }), sync);
      rig.pb.go('L');
      rig.step(20);
      rig.step(700);
      rig.pb.go('L');
      rig.step(720);
      near(rig.value(0), 0);
      near(rig.value(1), 0);
      rig.step(970);
      near(rig.value(0), sine(0.25));
    });
  }
});
