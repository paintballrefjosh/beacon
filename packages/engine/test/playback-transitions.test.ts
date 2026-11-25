import { describe, expect, it } from 'vitest';
import { createRig, cue, cuelist, program, slot } from './program-helper.js';

/**
 * Transitions that start while another one is running (release, GO and Back during a fade),
 * Pause / Resume, and what Back does on the first cue. Frames are driven with a virtual clock.
 */

const near = (actual: number, expected: number, digits = 3): void => {
  expect(actual).toBeCloseTo(expected, digits);
};

function basic() {
  return [slot({ key: 'f1/Dimmer', address: 1 }), slot({ key: 'f1/ColorAdd_R', address: 2 })];
}

function single(cues: ReturnType<typeof cue>[], options: Parameters<typeof cuelist>[2] = {}) {
  return createRig(1, program(basic(), [cuelist('L', cues, options)]));
}

describe('a transition that starts during a fade starts from the current level', () => {
  /** c1 fades 0 -> 1 over 4 s (at 1 s the level is 0.25); c2 fades on to 0.4. */
  const midFade = () => {
    const rig = single(
      [
        cue('c1', { 0: 1, 1: 0.8 }, { timing: { fadeSec: 4 } }),
        cue('c2', { 0: 0.4, 1: 0.2 }, { timing: { fadeSec: 4 } }),
      ],
      { releaseTimeSec: 2 },
    );
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(0), 0.25);
    return rig;
  };

  it('release fades out from the in-between level, never from the target', () => {
    const rig = midFade();
    rig.pb.release('L');
    rig.step(1020);
    // The release is applied by the frame at 1020 ms, where the fade-in is at 25.5 %.
    const start = rig.value(0);
    near(start, 0.255, 2); // where the fade-in had got to
    for (let t = 1040; t <= 3000; t += 20) {
      rig.step(t);
      expect(rig.value(0)).toBeLessThanOrEqual(start + 1e-6);
    }
    rig.step(2020); // halfway through the 2 s release
    near(rig.value(0), start / 2, 2);
    rig.step(3100);
    near(rig.value(0), 0);
  });

  it('release reports the fill the fade-out starts from (not full)', () => {
    const rig = midFade();
    rig.pb.release('L');
    rig.step(1020);
    const state = rig.state('L');
    expect(state).toMatchObject({ releasing: true, leavingCueIndex: 0, leavingCueId: 'c1' });
    near(state.leavingFrom, 0.255, 2); // the cue was 25.5 % through its fade at 1020 ms
    expect(state.leavingFrom).toBeLessThan(0.5);
  });

  it('release of a finished cue starts the fill from full', () => {
    const rig = midFade();
    rig.step(5000);
    rig.pb.release('L');
    rig.step(5020);
    near(rig.state('L').leavingFrom, 1);
  });

  it('GO to the next cue continues from the in-between level', () => {
    const rig = midFade();
    rig.pb.go('L');
    rig.step(1020);
    near(rig.value(0), 0.25, 2);
    rig.step(3020); // halfway through c2's 4 s fade, from 0.25 to 0.4
    near(rig.value(0), 0.325, 2);
  });

  it('Back during a fade continues from the in-between level', () => {
    const rig = midFade();
    rig.pb.go('L');
    rig.step(1020); // fading to c2 from 0.25
    rig.step(2020);
    const level = rig.value(0);
    expect(level).toBeGreaterThan(0.25);
    rig.pb.back('L');
    rig.step(2040);
    near(rig.value(0), level, 2);
    rig.step(4040); // c1's fade is 4 s: halfway from `level` up to 1
    near(rig.value(0), level + (1 - level) * 0.5, 2);
  });
});

describe('Back reports the cue it leaves', () => {
  const cues = () => [
    cue('c1', { 0: 0.2 }, { timing: { fadeSec: 1 } }),
    cue('c2', { 0: 0.8 }, { timing: { fadeSec: 4 } }),
    cue('c3', { 0: 0.5 }, { timing: { fadeSec: 2 } }),
  ];

  it('the left cue recedes over the fade Back uses, the landed cue is reached', () => {
    const rig = single(cues());
    rig.pb.jump('L', 2);
    rig.step(0);
    rig.step(3000);
    expect(rig.state('L')).toMatchObject({ leavingCueIndex: -1, progress: 1 });
    rig.pb.back('L');
    rig.step(3020);
    rig.step(4020); // c2's own 4 s fade: a quarter of the way
    const state = rig.state('L');
    expect(state).toMatchObject({ activeCueIndex: 1, leavingCueIndex: 2, leavingCueId: 'c3' });
    near(state.leavingFrom, 1);
    near(state.progress, 0.25, 2);
    rig.step(7100);
    expect(rig.state('L')).toMatchObject({ leavingCueIndex: -1, progress: 1 });
  });

  it('with a back time the recede takes the back time', () => {
    const rig = createRig(
      1,
      program(basic(), [cuelist('L', cues())], { settings: { backTimeSec: 1 } }),
    );
    rig.pb.jump('L', 2);
    rig.step(0);
    rig.step(3000);
    rig.pb.back('L');
    rig.step(3020);
    rig.step(3520);
    near(rig.state('L').progress, 0.5, 1);
    rig.step(4100);
    expect(rig.state('L')).toMatchObject({ leavingCueIndex: -1, progress: 1 });
  });

  it('Back during the fade-in of the cue starts the recede from how far it had got', () => {
    const rig = single(cues());
    rig.pb.jump('L', 1);
    rig.step(0);
    rig.step(1000); // a quarter into c2's 4 s fade
    rig.pb.back('L');
    rig.step(1020);
    const state = rig.state('L');
    expect(state.leavingCueIndex).toBe(1);
    near(state.leavingFrom, 0.255, 2);
  });
});

describe('pause and resume', () => {
  const fade = () => single([cue('c1', { 0: 1 }, { timing: { fadeSec: 4 } })]);

  it('freezes the output and the reported progress, and carries on from there', () => {
    const rig = fade();
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(0), 0.25);
    rig.pb.pause('L');
    rig.step(1020);
    const held = rig.value(0);
    expect(rig.state('L').paused).toBe(true);
    for (let t = 1040; t <= 9000; t += 20) {
      rig.step(t);
      near(rig.value(0), held, 6);
      near(rig.state('L').progress, held, 2);
    }
    rig.pb.pause('L', false); // resume at the next frame
    rig.step(9020);
    expect(rig.state('L').paused).toBe(false);
    near(rig.value(0), held, 2);
    rig.step(9020 + 1500); // 1.5 s more of the fade
    near(rig.value(0), held + 1.5 / 4, 2);
    rig.step(9020 + 3100); // the rest (4 s in total, the pause not counted)
    near(rig.value(0), 1);
    expect(rig.state('L').progress).toBe(1);
  });

  it('toggles when `paused` is omitted', () => {
    const rig = fade();
    rig.pb.go('L');
    rig.step(0);
    rig.step(500);
    rig.pb.pause('L');
    rig.step(520);
    expect(rig.state('L').paused).toBe(true);
    rig.pb.pause('L');
    rig.step(540);
    expect(rig.state('L').paused).toBe(false);
  });

  it('does nothing while nothing moves', () => {
    const rig = fade();
    rig.pb.pause('L'); // idle
    rig.step(0);
    expect(rig.state('L').paused).toBe(false);
    rig.pb.go('L');
    rig.step(20);
    rig.step(5000); // the fade is over
    rig.pb.pause('L');
    rig.step(5020);
    expect(rig.state('L').paused).toBe(false);
  });

  it('freezes a follow timer too', () => {
    const rig = single([
      cue('c1', { 0: 0.5 }, { timing: { fadeSec: 1 } }),
      cue('c2', { 0: 1 }, { trigger: { kind: 'follow', waitSec: 2 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(1500); // c1 done; c2 follows at 3000
    rig.pb.pause('L');
    rig.step(1520);
    rig.step(20_000);
    expect(rig.state('L').activeCueIndex).toBe(0);
    rig.pb.pause('L', false);
    rig.step(20_020);
    rig.step(20_020 + 1300); // 1.5 s of the 2 s wait were left: still waiting
    expect(rig.state('L').activeCueIndex).toBe(0);
    rig.step(20_020 + 1600);
    expect(rig.state('L').activeCueIndex).toBe(1);
  });

  it('freezes a release fade', () => {
    const rig = single([cue('c1', { 0: 1 })], { releaseTimeSec: 2 });
    rig.pb.go('L');
    rig.step(0);
    rig.pb.release('L');
    rig.step(20);
    rig.step(1020); // halfway
    near(rig.value(0), 0.5, 2);
    rig.pb.pause('L');
    rig.step(1040);
    const held = rig.value(0);
    rig.step(6000);
    near(rig.value(0), held, 6);
    expect(rig.state('L')).toMatchObject({ releasing: true, paused: true });
    rig.pb.pause('L', false);
    rig.step(6020);
    rig.step(7100);
    near(rig.value(0), 0);
    expect(rig.state('L')).toMatchObject({ releasing: false, paused: false });
  });

  it('GO on a paused cuelist resumes it and does not advance', () => {
    const rig = single([
      cue('c1', { 0: 1 }, { timing: { fadeSec: 4 } }),
      cue('c2', { 0: 0.2 }, { timing: { fadeSec: 1 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    rig.pb.pause('L');
    rig.step(1020);
    rig.step(3000);
    rig.pb.go('L');
    rig.step(3020);
    expect(rig.state('L')).toMatchObject({ paused: false, activeCueIndex: 0 });
    rig.step(3020 + 3100);
    near(rig.value(0), 1);
    expect(rig.state('L').activeCueIndex).toBe(0);
    rig.pb.go('L'); // a second GO advances
    rig.step(6200);
    expect(rig.state('L').activeCueIndex).toBe(1);
  });

  it('Back, Jump and Release resume a paused cuelist first', () => {
    const cues = () => [
      cue('c1', { 0: 0.2 }, { timing: { fadeSec: 1 } }),
      cue('c2', { 0: 1 }, { timing: { fadeSec: 4 } }),
    ];
    for (const act of ['back', 'jump', 'release'] as const) {
      const rig = single(cues());
      rig.pb.jump('L', 1);
      rig.step(0);
      rig.step(1000);
      rig.pb.pause('L');
      rig.step(1020);
      if (act === 'back') rig.pb.back('L');
      else if (act === 'jump') rig.pb.jump('L', 0);
      else rig.pb.release('L', 0.5);
      rig.step(1040);
      expect(rig.state('L').paused, act).toBe(false);
      rig.step(6000);
      near(rig.value(0), act === 'release' ? 0 : 0.2, 3);
    }
  });
});

describe('Back on the first cue', () => {
  const cues = () => [
    cue('c1', { 0: 0.4 }, { timing: { fadeSec: 1 } }),
    cue('c2', { 0: 0.8 }, { timing: { fadeSec: 1 } }),
    cue('c3', { 0: 0.6 }, { timing: { fadeSec: 1 } }),
  ];
  const onFirst = (options: Parameters<typeof cuelist>[2]) => {
    const rig = single(cues(), options);
    rig.pb.go('L');
    rig.step(0);
    rig.step(2000);
    rig.pb.back('L');
    rig.step(2020);
    rig.step(4000);
    return rig;
  };

  it('stay: does nothing on a list that does not wrap (today)', () => {
    const rig = onFirst({ backFromFirst: 'stay' });
    expect(rig.state('L').activeCueIndex).toBe(0);
    near(rig.value(0), 0.4);
  });

  it('stay: goes to the last cue on a list that wraps (today)', () => {
    const rig = onFirst({ backFromFirst: 'stay', wrap: true });
    expect(rig.state('L').activeCueIndex).toBe(2);
    near(rig.value(0), 0.6);
  });

  it('last: goes to the last cue', () => {
    const rig = onFirst({ backFromFirst: 'last' });
    expect(rig.state('L').activeCueIndex).toBe(2);
    near(rig.value(0), 0.6);
  });

  it('release: releases the cuelist over its release time', () => {
    const rig = single(cues(), { backFromFirst: 'release', releaseTimeSec: 2, wrap: true });
    rig.pb.go('L');
    rig.step(0);
    rig.step(2000);
    rig.pb.back('L');
    rig.step(2020);
    rig.step(3020); // half of the 2 s release
    expect(rig.state('L')).toMatchObject({ releasing: true, activeCueIndex: -1 });
    near(rig.value(0), 0.2, 2);
    rig.step(4100);
    expect(rig.state('L')).toMatchObject({ releasing: false, activeCueIndex: -1 });
    near(rig.value(0), 0);
  });

  it('Back from a later cue is unaffected', () => {
    const rig = single(cues(), { backFromFirst: 'release' });
    rig.pb.jump('L', 2);
    rig.step(0);
    rig.pb.back('L');
    rig.step(20);
    rig.step(2000);
    expect(rig.state('L').activeCueIndex).toBe(1);
  });
});
