import type { ProgramSlot } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { createRig, cue, cuelist, program, slot, slotValues } from './program-helper.js';

/**
 * Deterministic playback tests: frames are driven with a virtual clock (`rig.step(ms)`), so
 * fades, delays and triggers are exact. Frame time = the time passed to `step`; a command is
 * applied at the next frame's time.
 */

const near = (actual: number, expected: number, digits = 3): void => {
  expect(actual).toBeCloseTo(expected, digits);
};

/** Slots: 0 intensity (u1 ch1), 1 color (ch2), 2 position (ch3). */
function basic() {
  return [
    slot({ key: 'f1/Dimmer', address: 1 }),
    slot({ key: 'f1/ColorAdd_R', address: 2 }),
    slot({ key: 'f1/Pan', address: 3, category: 'Position', intensity: false }),
  ];
}

function single(cues: ReturnType<typeof cue>[], options: Parameters<typeof cuelist>[2] = {}) {
  return createRig(1, program(basic(), [cuelist('L', cues, options)]));
}

describe('fades', () => {
  it('fades intensity linearly and encodes it to DMX', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } })]);
    rig.pb.go('L');
    rig.step(0);
    near(rig.value(0), 0);
    rig.step(250);
    near(rig.value(0), 0.25);
    rig.step(500);
    near(rig.value(0), 0.5);
    expect(rig.byte(1, 1)).toBe(128);
    rig.step(1000);
    near(rig.value(0), 1);
    expect(rig.byte(1, 1)).toBe(255);
    rig.step(5000);
    near(rig.value(0), 1);
  });

  it('applies a zero-time GO on the very next frame', () => {
    const rig = single([cue('c1', { 0: 1, 1: 0.5 })]);
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(0);
    rig.pb.go('L');
    rig.step(20);
    expect(rig.byte(1, 1)).toBe(255);
    expect(rig.byte(1, 2)).toBe(128);
  });

  it('eases with smoothstep', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1, curve: 'ease' } })]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(250);
    near(rig.value(0), 0.15625);
    rig.step(500);
    near(rig.value(0), 0.5);
    rig.step(750);
    near(rig.value(0), 0.84375);
    rig.step(1000);
    near(rig.value(0), 1);
  });

  it('has no delay: the fade starts at once', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } })]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(500);
    near(rig.value(0), 0.5);
    rig.step(1000);
    near(rig.value(0), 1);
  });

  it('rising intensity, falling intensity and every other category share one fade time', () => {
    const slots = [
      slot({ key: 'f1/Dimmer', address: 1 }),
      slot({ key: 'f2/Dimmer', address: 2 }),
      slot({ key: 'f1/ColorAdd_R', address: 3 }),
      slot({ key: 'f1/Pan', address: 4, category: 'Position', intensity: false }),
    ];
    const rig = createRig(
      1,
      program(slots, [
        cuelist('L', [
          cue('c1', { 0: 1, 1: 0, 2: 0.2, 3: 0.8 }, { timing: { fadeSec: 1 } }),
          cue('c2', { 0: 0, 1: 1, 2: 1, 3: 0.2 }, { timing: { fadeSec: 2 } }),
        ]),
      ]),
    );
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(0), 1);
    near(rig.value(3), 0.8);
    rig.pb.go('L');
    rig.step(1000); // same frame time: GO applied at 1000
    rig.step(2000); // halfway through the 2 s fade, for all of them
    near(rig.value(0), 0.5); // intensity falling
    near(rig.value(1), 0.5); // intensity rising
    near(rig.value(2), 0.6); // color
    near(rig.value(3), 0.5); // position
    rig.step(3000);
    near(rig.value(0), 0);
    near(rig.value(1), 1);
    near(rig.value(2), 1);
    near(rig.value(3), 0.2);
  });

  it("'snap' curve jumps as the cue starts", () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1, curve: 'snap' } })]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(20);
    near(rig.value(0), 1);
  });

  it('discrete slots snap as the cue starts (snapAt 0) or halfway through the fade (0.5)', () => {
    for (const [snapAt, at] of [
      [0, 20],
      [0.5, 1000],
    ] as const) {
      const slots = [slot({ key: 'f/Gobo', address: 1, snap: true, intensity: false })];
      const rig = createRig(
        1,
        program(slots, [cuelist('L', [cue('c1', { 0: 1 }, { timing: { fadeSec: 2 } })])], {
          settings: { snapAt },
        }),
      );
      rig.pb.go('L');
      rig.step(0);
      rig.step(Math.max(at - 20, 1));
      near(rig.value(0), snapAt === 0 ? 1 : 0);
      rig.step(at);
      near(rig.value(0), 1);
    }
  });

  it('starts a new cue from the current mid-fade value', () => {
    const rig = single([
      cue('c1', { 0: 1 }, { timing: { fadeSec: 2 } }),
      cue('c2', { 0: 0 }, { timing: { fadeSec: 1 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(0), 0.5);
    rig.pb.go('L');
    rig.step(1000);
    rig.step(1500);
    near(rig.value(0), 0.25);
    rig.step(2000);
    near(rig.value(0), 0);
  });

  it('reports progress and runtime state', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 2 } }), cue('c2', { 0: 0 })]);
    rig.step(0);
    expect(rig.state('L')).toMatchObject({
      activeCueIndex: -1,
      activeCueId: null,
      nextCueIndex: 0,
      releasing: false,
      master: 1,
    });
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    const s = rig.state('L');
    expect(s.activeCueIndex).toBe(0);
    expect(s.activeCueId).toBe('c1');
    expect(s.nextCueIndex).toBe(1);
    near(s.progress, 0.5);
    rig.step(2000);
    expect(rig.state('L').progress).toBe(1);
  });
});

describe('merge: priority, HTP and LTP', () => {
  function two(a: Parameters<typeof cuelist>[2], b: Parameters<typeof cuelist>[2]) {
    return createRig(
      1,
      program(basic(), [
        cuelist('A', [cue('a1', { 0: 0.8, 1: 0.2 })], a),
        cuelist('B', [cue('b1', { 0: 0.4, 1: 0.8 })], b),
      ]),
    );
  }

  it('HTP intensity at equal priority', () => {
    const rig = two({}, {});
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(0);
    near(rig.value(0), 0.8);
    rig.pb.jump('A', 0);
    rig.step(20);
    near(rig.value(0), 0.8);
  });

  it('LTP intensity at equal priority: the most recently activated list wins', () => {
    const rig = two({ intensityMerge: 'LTP' }, { intensityMerge: 'LTP' });
    rig.pb.go('A');
    rig.step(0);
    rig.pb.go('B');
    rig.step(20);
    near(rig.value(0), 0.4);
    rig.pb.jump('A', 0);
    rig.step(40);
    near(rig.value(0), 0.8);
  });

  it('higher priority wins over lower, even for intensity and even when lower is brighter', () => {
    const rig = two({ priority: 0 }, { priority: 5 });
    rig.pb.go('B');
    rig.pb.go('A');
    rig.step(0);
    near(rig.value(0), 0.4);
    near(rig.value(1), 0.8);
  });

  it('non-intensity is LTP by most recent activation at equal priority', () => {
    const rig = two({}, {});
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(0);
    near(rig.value(1), 0.8);
    rig.pb.jump('A', 0);
    rig.step(20);
    near(rig.value(1), 0.2);
  });

  it('priority beats recency for non-intensity', () => {
    const rig = two({ priority: 2 }, {});
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(0);
    near(rig.value(1), 0.2);
  });

  it('releasing the higher-priority list restores the lower layer', () => {
    const rig = two({ priority: 5, releaseTimeSec: 1 }, { priority: 0 });
    rig.pb.go('B');
    rig.pb.go('A');
    rig.step(0);
    near(rig.value(1), 0.2);
    rig.pb.release('A');
    rig.step(20);
    rig.step(500);
    near(rig.value(1), 0.2); // non-intensity held until the release finishes
    rig.step(1020);
    near(rig.value(1), 0.8);
    near(rig.value(0), 0.4);
  });
});

describe('programmer and parked', () => {
  it('overrides the cuelists for the slots it holds, fades in, and fades out on clear', () => {
    const rig = single([cue('c1', { 0: 0.2, 1: 0.5 }), cue('c2', { 0: 0.5, 1: 0.5 })]);
    rig.pb.go('L');
    rig.step(0);
    rig.pb.setProgrammer(slotValues({ 0: 1 }), 1);
    rig.step(20);
    rig.step(520);
    near(rig.value(0), 0.6);
    near(rig.value(1), 0.5); // untouched slot
    rig.step(1020);
    near(rig.value(0), 1);

    // Cuelist changes underneath: the programmer still wins.
    rig.pb.go('L');
    rig.step(1100);
    near(rig.value(0), 1);

    rig.pb.clearProgrammer(1);
    rig.step(1200);
    rig.step(1700);
    near(rig.value(0), 0.75); // halfway between programmer (1) and cuelist (0.5)
    rig.step(2200);
    near(rig.value(0), 0.5);
    rig.step(3000);
    near(rig.value(0), 0.5);
  });

  it('a zero-fade programmer applies immediately and a zero-fade clear removes it', () => {
    const rig = single([cue('c1', { 0: 0.2 })]);
    rig.pb.go('L');
    rig.pb.setProgrammer(slotValues({ 0: 0.9, 2: 0.3 }), 0);
    rig.step(0);
    near(rig.value(0), 0.9);
    near(rig.value(2), 0.3);
    rig.pb.clearProgrammer(0);
    rig.step(20);
    near(rig.value(0), 0.2);
    near(rig.value(2), 0);
  });

  it('parked values are an absolute override above the programmer and the cuelists', () => {
    const rig = single([cue('c1', { 0: 1 })]);
    rig.pb.go('L');
    rig.pb.setProgrammer(slotValues({ 0: 0.7 }), 0);
    rig.pb.setParked(slotValues({ 0: 0.25 }));
    rig.step(0);
    near(rig.value(0), 0.25);
    expect(rig.byte(1, 1)).toBe(64);
    rig.pb.setParked(slotValues({}));
    rig.step(20);
    near(rig.value(0), 0.7);
  });

  it('parked intensity is still scaled by the masters', () => {
    const rig = single([]);
    rig.pb.setParked(slotValues({ 0: 1 }));
    rig.pipeline.state.grandMaster = 0.5;
    rig.step(0);
    near(rig.value(0), 0.5);
  });
});

describe('masters', () => {
  it('a cuelist master scales that cuelist intensity only, before the merge', () => {
    const rig = createRig(
      1,
      program(basic(), [
        cuelist('A', [cue('a1', { 0: 1, 1: 0.8 })]),
        cuelist('B', [cue('b1', { 0: 0.4 })]),
      ]),
    );
    rig.pb.go('A');
    rig.pb.go('B');
    rig.pb.setCuelistMaster('A', 0.5);
    rig.step(0);
    near(rig.value(0), 0.5);
    near(rig.value(1), 0.8); // non-intensity is not scaled
    rig.pb.setCuelistMaster('A', 0.2);
    rig.step(20);
    near(rig.value(0), 0.4); // B's 0.4 now wins HTP over A's 0.2
    expect(rig.state('A').master).toBe(0.2);
  });

  it('initial masterLevel from the program is used', () => {
    const rig = single([cue('c1', { 0: 1 })], { masterLevel: 0.25 });
    rig.pb.go('L');
    rig.step(0);
    near(rig.value(0), 0.25);
  });

  it('Grand Master and Blackout scale all intensity slots, including virtual ones', () => {
    const slots = [
      slot({ key: 'fx/Dimmer', universe: 0, address: 0 }),
      slot({ key: 'fx/ColorAdd_R', address: 1, scaledBy: 0, intensity: false }),
      slot({ key: 'fx/ColorAdd_G', address: 2, scaledBy: 0, intensity: false }),
    ];
    const rig = createRig(1, program(slots, [cuelist('L', [cue('c1', { 0: 1, 1: 1, 2: 0.5 })])]));
    rig.pb.go('L');
    rig.step(0);
    expect([rig.byte(1, 1), rig.byte(1, 2)]).toEqual([255, 128]);
    rig.pipeline.state.grandMaster = 0.5;
    rig.step(20);
    expect([rig.byte(1, 1), rig.byte(1, 2)]).toEqual([128, 64]);
    near(rig.value(0), 0.5); // virtual slot value after the masters
    near(rig.value(1), 1); // emitter slot: the virtual dimmer is not multiplied into it here
    rig.pipeline.state.blackout = true;
    rig.step(40);
    expect([rig.byte(1, 1), rig.byte(1, 2)]).toEqual([0, 0]);
    rig.pipeline.state.blackout = false;
    rig.pipeline.state.grandMaster = 1;
    rig.step(60);
    expect([rig.byte(1, 1), rig.byte(1, 2)]).toEqual([255, 128]);
  });
});

describe('output transform and encoding', () => {
  it('applies the virtual dimmer, then encodes', () => {
    const slots = [
      slot({ key: 'fx/Dimmer', universe: 0, address: 0 }),
      slot({ key: 'fx/ColorAdd_R', address: 1, scaledBy: 0, intensity: false }),
    ];
    const rig = createRig(1, program(slots, [cuelist('L', [cue('c1', { 0: 0.5, 1: 1 })])]));
    rig.pb.go('L');
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(128);
  });

  it('inverts non-intensity slots (pan/tilt invert) and applies dimmer curves to intensity', () => {
    const slots = [
      slot({ key: 'a/Pan', address: 1, invert: true, intensity: false }),
      slot({ key: 'b/Dimmer', address: 2, curve: 1 }),
      slot({ key: 'c/Dimmer', address: 3, curve: 2 }),
      slot({ key: 'd/Dimmer', address: 4, curve: 2 }),
      slot({ key: 'e/Dimmer', address: 5 }),
    ];
    const rig = createRig(
      1,
      program(slots, [cuelist('L', [cue('c1', { 0: 0.25, 1: 0.5, 2: 0.5, 3: 0.25, 4: 0.5 })])]),
    );
    rig.pb.go('L');
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(191); // 1 - 0.25
    expect(rig.byte(1, 2)).toBe(64); // square: 0.25
    expect(rig.byte(1, 3)).toBe(128); // smoothstep(0.5) = 0.5
    expect(rig.byte(1, 4)).toBe(40); // smoothstep(0.25) = 0.15625
    expect(rig.byte(1, 5)).toBe(128); // linear
    near(rig.value(1), 0.5); // published values are before the output transform
  });

  it('adds the offset before clamping and inverting (pan/tilt offset)', () => {
    const slots = [
      slot({ key: 'a/Pan', address: 1, intensity: false, offset: 0.1 }),
      slot({ key: 'b/Pan', address: 2, intensity: false, offset: 0.1, invert: true }),
      slot({ key: 'c/Pan', address: 3, intensity: false, offset: -0.25 }),
      slot({ key: 'd/Pan', address: 4, intensity: false, offset: 0.2, invert: true }),
      slot({ key: 'e/Pan', address: 5, intensity: false, offset: 0.2 }),
      slot({ key: 'f/Pan', address: 6, resolution: 16, intensity: false, offset: 0.25 }),
    ];
    const rig = createRig(
      1,
      program(slots, [
        cuelist('L', [cue('c1', { 0: 0.5, 1: 0.5, 2: 0.1, 3: 0.9, 4: 0.9, 5: 0.5 })]),
      ]),
    );
    rig.pb.go('L');
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(153); // 0.5 + 0.1
    expect(rig.byte(1, 2)).toBe(102); // 1 - (0.5 + 0.1): offset first, invert last
    expect(rig.byte(1, 3)).toBe(0); // 0.1 - 0.25 clamps at 0
    expect(rig.byte(1, 4)).toBe(0); // 0.9 + 0.2 clamps at 1, then inverts to 0
    expect(rig.byte(1, 5)).toBe(255); // clamps at 1
    const v = Math.round(0.75 * 65535);
    expect([rig.byte(1, 6), rig.byte(1, 7)]).toEqual([v >> 8, v & 255]);
    near(rig.value(0), 0.5); // published values are before the offset
  });

  it('applies the offset to a slot nothing sets (the default) and while fading', () => {
    const slots = [
      slot({ key: 'a/Pan', address: 1, intensity: false, default: 0.5, offset: 0.25 }),
      slot({ key: 'b/Pan', address: 2, intensity: false, offset: 0.25 }),
    ];
    const rig = createRig(
      1,
      program(slots, [cuelist('L', [cue('c1', { 1: 0.5 }, { timing: { fadeSec: 1 } })])]),
    );
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(191); // default 0.5 + 0.25
    rig.pb.go('L');
    rig.step(10);
    rig.step(510);
    expect(rig.byte(1, 2)).toBe(128); // 0.25 halfway through the fade, + 0.25
    rig.step(1010);
    expect(rig.byte(1, 2)).toBe(191); // 0.5 + 0.25
  });

  it('encodes 16-bit slots across a fade (coarse byte first)', () => {
    const slots = [slot({ key: 'f/Pan', address: 5, resolution: 16, intensity: false })];
    const rig = createRig(
      1,
      program(slots, [cuelist('L', [cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } })])]),
    );
    rig.pb.go('L');
    rig.step(0);
    rig.step(500);
    const v = Math.round(0.5 * 65535);
    expect([rig.byte(1, 5), rig.byte(1, 6)]).toEqual([v >> 8, v & 255]);
    rig.step(1000);
    expect([rig.byte(1, 5), rig.byte(1, 6)]).toEqual([255, 255]);
  });
});

describe('release', () => {
  it('fades intensity out over the release time, holds the rest, then drops all claims', () => {
    const rig = single([cue('c1', { 0: 1, 1: 0.6 })], { releaseTimeSec: 1 });
    rig.pb.go('L');
    rig.step(0);
    rig.pb.release('L');
    rig.step(100);
    rig.step(600);
    near(rig.value(0), 0.5);
    near(rig.value(1), 0.6);
    expect(rig.state('L')).toMatchObject({ releasing: true, activeCueIndex: -1 });
    rig.step(1100);
    near(rig.value(0), 0);
    near(rig.value(1), 0); // claim dropped: back to the slot default
    expect(rig.state('L')).toMatchObject({ releasing: false, activeCueIndex: -1, nextCueIndex: 0 });
    expect(rig.events.filter((e) => e.kind === 'released')).toEqual([
      { kind: 'released', cuelistId: 'L', cueId: 'c1', at: 1_001_100, by: null, direct: false },
    ]);
  });

  it('accepts an explicit release time, and zero releases immediately', () => {
    const rig = single([cue('c1', { 0: 1 })], { releaseTimeSec: 10 });
    rig.pb.go('L');
    rig.step(0);
    rig.pb.release('L', 0.5);
    rig.step(100);
    rig.step(350);
    near(rig.value(0), 0.5, 1);
    rig.step(700);
    near(rig.value(0), 0);
    rig.pb.go('L');
    rig.step(720);
    near(rig.value(0), 1);
    rig.pb.release('L', 0);
    rig.step(740);
    near(rig.value(0), 0);
  });

  it('releaseAll releases every active cuelist', () => {
    const rig = createRig(
      1,
      program(basic(), [
        cuelist('A', [cue('a1', { 0: 1 })], { releaseTimeSec: 1 }),
        cuelist('B', [cue('b1', { 1: 1 })], { releaseTimeSec: 1 }),
      ]),
    );
    rig.pb.go('A');
    rig.pb.go('B');
    rig.step(0);
    rig.pb.releaseAll(0.5);
    rig.step(20);
    rig.step(600);
    near(rig.value(0), 0);
    near(rig.value(1), 0);
    expect(rig.state('A').activeCueIndex).toBe(-1);
    expect(rig.state('B').activeCueIndex).toBe(-1);
  });

  it('GO during a release re-activates the list', () => {
    const rig = single([cue('c1', { 0: 1 })], { releaseTimeSec: 2 });
    rig.pb.go('L');
    rig.step(0);
    rig.pb.release('L');
    rig.step(20);
    rig.step(1020);
    near(rig.value(0), 0.5);
    rig.pb.go('L');
    rig.step(1040);
    rig.step(3000);
    near(rig.value(0), 1);
    expect(rig.state('L')).toMatchObject({ releasing: false, activeCueIndex: 0 });
  });
});

describe('back, jump and wrap', () => {
  const cues = () => [
    cue('c1', { 0: 0.2 }, { timing: { fadeSec: 1 } }),
    cue('c2', { 0: 0.8 }, { timing: { fadeSec: 4 } }),
    cue('c3', { 0: 0.5 }),
  ];

  it('back goes to the previous cue using that cue timing', () => {
    const rig = single(cues());
    rig.pb.jump('L', 1);
    rig.step(0);
    rig.step(4000);
    near(rig.value(0), 0.8);
    rig.pb.back('L');
    rig.step(4000);
    rig.step(4500);
    near(rig.value(0), 0.5); // c1 timing: fadeOut 1 s from 0.8 to 0.2, halfway
    rig.step(5000);
    near(rig.value(0), 0.2);
    expect(rig.state('L').activeCueId).toBe('c1');
  });

  it('back uses settings.backTimeSec when set', () => {
    const rig = createRig(
      1,
      program(basic(), [cuelist('L', cues())], { settings: { backTimeSec: 2 } }),
    );
    rig.pb.jump('L', 1);
    rig.step(0);
    rig.step(4000);
    rig.pb.back('L');
    rig.step(4000);
    rig.step(5000);
    near(rig.value(0), 0.5);
    rig.step(6000);
    near(rig.value(0), 0.2);
  });

  it('back at the first cue does nothing without wrap, and goes to the last with wrap', () => {
    const rig = single(cues());
    rig.pb.go('L');
    rig.step(0);
    rig.pb.back('L');
    rig.step(20);
    expect(rig.state('L').activeCueIndex).toBe(0);

    const wrapped = single(cues(), { wrap: true });
    wrapped.pb.go('L');
    wrapped.step(0);
    wrapped.pb.back('L');
    wrapped.step(20);
    expect(wrapped.state('L').activeCueIndex).toBe(2);
  });

  it('jump goes directly to a cue and activates an idle list; bad indexes are reported', () => {
    const rig = single(cues());
    rig.pb.jump('L', 2);
    rig.step(0);
    expect(rig.state('L')).toMatchObject({ activeCueIndex: 2, activeCueId: 'c3' });
    near(rig.value(0), 0.5);
    rig.pb.jump('L', 7);
    rig.step(20);
    expect(rig.state('L').activeCueIndex).toBe(2);
    expect(rig.notices.some((n) => /out of range/.test(n))).toBe(true);
  });

  it('GO at the last cue does nothing without wrap, and wraps to the first with wrap', () => {
    const rig = single(cues());
    rig.pb.jump('L', 2);
    rig.step(0);
    expect(rig.state('L').nextCueIndex).toBe(-1);
    rig.pb.go('L');
    rig.step(20);
    expect(rig.state('L').activeCueIndex).toBe(2);

    const wrapped = single(cues(), { wrap: true });
    wrapped.pb.jump('L', 2);
    wrapped.step(0);
    expect(wrapped.state('L').nextCueIndex).toBe(0);
    wrapped.pb.go('L');
    wrapped.step(20);
    expect(wrapped.state('L').activeCueIndex).toBe(0);
  });

  it('reports unknown cuelists without throwing', () => {
    const rig = single(cues());
    rig.pb.go('nope');
    rig.step(0);
    expect(rig.notices.some((n) => /unknown cuelist nope/.test(n))).toBe(true);
  });
});

describe('unrecorded fixtures (release vs hold)', () => {
  const slots = () => [
    slot({ key: 'f1/Dimmer', address: 1 }),
    slot({ key: 'f1/ColorAdd_R', address: 2 }),
    slot({ key: 'f2/Dimmer', address: 3 }),
    slot({ key: 'f2/ColorAdd_R', address: 4 }),
  ];
  const cues = () => [
    cue('c1', { 0: 1, 1: 0.7, 2: 1, 3: 0.9 }),
    cue('c2', { 0: 0.5, 1: 0.7 }, { timing: { fadeSec: 2 } }),
  ];

  it("'release' fades unrecorded intensity out (fade-out timing) and drops other claims at the end", () => {
    const rig = createRig(
      1,
      program(slots(), [cuelist('L', cues(), { unrecordedFixtures: 'release' })]),
    );
    rig.pb.go('L');
    rig.step(0);
    rig.pb.go('L');
    rig.step(100);
    rig.step(600);
    near(rig.value(2), 0.75); // a quarter into the 2 s fade
    near(rig.value(3), 0.9); // non-intensity held until the end of its fade
    rig.step(1100);
    near(rig.value(2), 0.5); // halfway through the 2 s fade-out
    near(rig.value(3), 0.9);
    rig.step(2200);
    near(rig.value(2), 0);
    near(rig.value(3), 0); // dropped at 100 + 2 s: the default shows
  });

  it("'hold' keeps unrecorded slots exactly as they were", () => {
    const rig = createRig(
      1,
      program(slots(), [cuelist('L', cues(), { unrecordedFixtures: 'hold' })]),
    );
    rig.pb.go('L');
    rig.step(0);
    rig.pb.go('L');
    rig.step(100);
    rig.step(5000);
    near(rig.value(2), 1);
    near(rig.value(3), 0.9);
    near(rig.value(0), 0.5);
  });

  it("a released slot's claim is dropped so the lower layer shows through", () => {
    const rig = createRig(
      1,
      program(slots(), [
        cuelist('Low', [cue('l1', { 3: 0.33 })], { priority: 0 }),
        cuelist('L', cues(), { priority: 1 }),
      ]),
    );
    rig.pb.go('Low');
    rig.pb.go('L');
    rig.step(0);
    near(rig.value(3), 0.9);
    rig.pb.go('L');
    rig.step(100);
    rig.step(2200);
    near(rig.value(3), 0.33);
  });
});

describe('triggers: follow, wait, link', () => {
  it('chains follow triggers: waitSec after the previous cue completes', () => {
    const rig = single([
      cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } }),
      cue('c2', { 0: 0.5 }, { trigger: { kind: 'follow', waitSec: 0.5 }, timing: { fadeSec: 1 } }),
      cue('c3', { 0: 0 }, { trigger: { kind: 'follow', waitSec: 0 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    near(rig.state('L').pendingTriggerSec ?? -1, 1.5);
    rig.run(3000);
    const timeline = rig.events.map((e) => `${e.kind}:${e.cueId}@${e.at - 1_000_000}`);
    expect(timeline).toEqual([
      'started:c1@0',
      'completed:c1@1000',
      'started:c2@1500', // follow 0.5 s after c1 completed
      'completed:c2@2500',
      'started:c3@2500', // follow 0 chains straight through
      'completed:c3@2500',
    ]);
    near(rig.value(0), 0);
    expect(rig.state('L')).toMatchObject({ activeCueId: 'c3', pendingTriggerSec: null });
  });

  it('wait triggers fire waitSec after the previous cue starts (during its fade)', () => {
    const rig = single([
      cue('c1', { 0: 1 }, { timing: { fadeSec: 4 } }),
      cue('c2', { 1: 1 }, { trigger: { kind: 'wait', waitSec: 1 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.run(960);
    expect(rig.events.map((e) => e.kind + ':' + e.cueId)).toEqual(['started:c1']);
    rig.run(1100);
    expect(rig.events.map((e) => e.kind + ':' + e.cueId)).toContain('started:c2');
    const start = rig.events.find((e) => e.kind === 'started' && e.cueId === 'c2');
    expect(start?.at).toBe(1_001_000);
  });

  it('follow chains run through at the exact scheduled times, whatever the frame rate', () => {
    const rig = single([
      cue('c1', { 0: 1 }, { timing: { fadeSec: 0.5 } }),
      cue('c2', { 0: 0 }, { trigger: { kind: 'follow', waitSec: 0.25 }, timing: { fadeSec: 0.5 } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    rig.run(2000, 33);
    expect(rig.events.find((e) => e.kind === 'started' && e.cueId === 'c2')?.at).toBe(1_000_750);
  });

  it('a zero-time follow loop with wrap cannot hang a frame (chain limit)', () => {
    const looping = single(
      [
        cue('c1', { 0: 1 }, { trigger: { kind: 'follow', waitSec: 0 } }),
        cue('c2', { 0: 0 }, { trigger: { kind: 'follow', waitSec: 0 } }),
      ],
      { wrap: true },
    );
    looping.pb.go('L');
    looping.step(0);
    const afterFirst = looping.events.length;
    expect(afterFirst).toBeGreaterThan(10);
    expect(afterFirst).toBeLessThan(1000);
    looping.step(20);
    expect(looping.events.length).toBeGreaterThan(afterFirst); // keeps cycling, frame by frame
  });

  it('link takes the link loopCount times, then continues normally', () => {
    const rig = single([
      cue('c1', { 0: 0.1 }),
      cue('c2', { 0: 0.2 }, { link: { cueIndex: 0, loopCount: 2 } }),
      cue('c3', { 0: 0.3 }),
    ]);
    const seen: number[] = [];
    let t = 0;
    for (let i = 0; i < 6; i++) {
      rig.pb.go('L');
      rig.step((t += 20));
      seen.push(rig.state('L').activeCueIndex);
    }
    // go->c1; go->c2 (link, 1st)->c1; go->c2 (link, 2nd)->c1; go->c2 (exhausted, stays); go->c3
    expect(seen).toEqual([0, 0, 0, 1, 2, 2]);
  });

  it('link with a null loop count loops forever', () => {
    const rig = single([
      cue('c1', { 0: 0.1 }),
      cue('c2', { 0: 0.2 }, { link: { cueIndex: 0, loopCount: null } }),
    ]);
    rig.pb.go('L');
    rig.step(0);
    for (let i = 1; i <= 10; i++) {
      rig.pb.go('L');
      rig.step(i * 20);
      expect(rig.state('L').activeCueIndex).toBe(0);
    }
  });

  it('link fires after the cue completes, with the target cue timing', () => {
    const rig = single([
      cue('c1', { 0: 0 }, { timing: { fadeSec: 1 } }),
      cue('c2', { 0: 1 }, { timing: { fadeSec: 1 }, link: { cueIndex: 0, loopCount: 1 } }),
    ]);
    rig.pb.jump('L', 1);
    rig.step(0);
    rig.run(1000);
    near(rig.value(0), 1);
    rig.run(1500);
    near(rig.value(0), 0.5); // c1 started at 1000, fading out over 1 s
    expect(rig.state('L').activeCueId).toBe('c1');
  });
});

describe('mark (move-in-black)', () => {
  function markRig(secondCue: Parameters<typeof cue>[2] = {}) {
    const slots = [
      slot({ key: 'f1/Dimmer', address: 1 }),
      slot({ key: 'f1/ColorAdd_R', address: 2 }),
      slot({ key: 'f1/Pan', address: 3, category: 'Position', intensity: false }),
      slot({ key: 'f2/Dimmer', address: 4 }),
      slot({ key: 'f2/Pan', address: 5, category: 'Position', intensity: false }),
    ];
    return createRig(
      1,
      program(slots, [
        cuelist('L', [
          cue('c1', { 0: 0, 2: 0.1, 3: 1, 4: 0.2 }),
          cue(
            'c2',
            { 0: 1, 1: 1, 2: 0.9, 3: 1, 4: 0.8 },
            {
              ...secondCue,
              timing: { fadeSec: 1, ...secondCue.timing },
            },
          ),
        ]),
      ]),
    );
  }

  it('presets non-intensity values of dark fixtures during the current cue', () => {
    const rig = markRig();
    rig.pb.go('L');
    rig.step(0);
    expect(rig.pb.markedFixtures('L')).toBe(1);
    rig.step(500);
    near(rig.value(2), 0.5); // f1 is dark: pan already moving to 0.9
    near(rig.value(4), 0.2); // f2 is lit: untouched
    near(rig.value(1), 0.5); // the next cue's color is preset too
    rig.step(1000);
    near(rig.value(2), 0.9);
  });

  it('does not touch intensity, and the next GO finds the marked values in place', () => {
    const rig = markRig();
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(0), 0); // f1 intensity still 0 until the cue fires
    rig.pb.go('L');
    rig.step(1100);
    near(rig.value(2), 0.9);
    rig.step(1600);
    near(rig.value(0), 0.5);
    near(rig.value(4), 0.5);
  });

  it('can be disabled per cue', () => {
    const rig = markRig({ markEnabled: false });
    rig.pb.go('L');
    rig.step(0);
    rig.step(500);
    expect(rig.pb.markedFixtures('L')).toBe(0);
    near(rig.value(2), 0.1);
  });

  it('marks a fixture the current cue does not use when the next cue lights it', () => {
    const slots = [
      slot({ key: 'f1/Dimmer', address: 1 }),
      slot({ key: 'f1/Pan', address: 2, category: 'Position', intensity: false }),
      slot({ key: 'f2/Dimmer', address: 3 }),
    ];
    const rig = createRig(
      1,
      program(slots, [
        cuelist('L', [
          cue('c1', { 2: 1 }),
          cue('c2', { 0: 1, 1: 0.8 }, { timing: { fadeSec: 1 } }),
        ]),
      ]),
    );
    rig.pb.go('L');
    rig.step(0);
    expect(rig.pb.markedFixtures('L')).toBe(1);
    rig.step(500);
    near(rig.value(1), 0.4); // f1 pan already on its way while f1 is still dark
    near(rig.value(0), 0);
  });

  it('never marks fixtures whose intensity the cuelist does not control (color-only lists)', () => {
    const slots = [
      slot({ key: 'f1/Dimmer', address: 1 }),
      slot({ key: 'f1/ColorAdd_R', address: 2 }),
    ];
    const rig = createRig(
      1,
      program(slots, [
        cuelist('Look', [cue('l1', { 1: 0.2 }), cue('l2', { 1: 0.9 }, { timing: { fadeSec: 1 } })]),
      ]),
    );
    rig.pb.go('Look');
    rig.step(0);
    rig.step(500);
    expect(rig.pb.markedFixtures('Look')).toBe(0);
    near(rig.value(1), 0.2);
  });

  it('skips fixtures that are lit in the current cue', () => {
    const rig = markRig();
    rig.pb.go('L');
    rig.step(0);
    rig.step(1000);
    near(rig.value(4), 0.2);
  });
});

describe('loadProgram while running', () => {
  const v1 = () =>
    program(
      [slot({ key: 'A/Dimmer', address: 1 }), slot({ key: 'B/Dimmer', address: 2 })],
      [cuelist('L', [cue('c1', { 0: 1 }), cue('c2', { 0: 0.5, 1: 0.3 }), cue('c3', { 0: 0 })])],
    );

  it('keeps the active cue by id, snaps to the new targets, remaps slots by key', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.pb.go('L');
    rig.step(0);
    near(rig.value(0), 0.5);
    near(rig.value(1), 0.3);
    rig.pb.setCuelistMaster('L', 0.5);
    rig.pb.setProgrammer(slotValues({ 0: 0.8 }), 0);
    rig.step(20);

    const v2 = program(
      [
        slot({ key: 'B/Dimmer', address: 2 }),
        slot({ key: 'A/Dimmer', address: 1 }),
        slot({ key: 'C/Dimmer', address: 3 }),
      ],
      [
        cuelist('L', [
          cue('c1', { 1: 1 }),
          cue('c2', { 0: 0.2, 1: 0.6, 2: 1 }),
          cue('c3', { 1: 0 }),
        ]),
      ],
      { version: 2 },
    );
    rig.pb.loadProgram(v2);
    rig.step(40);
    expect(rig.pb.programVersion).toBe(2);
    expect(rig.state('L')).toMatchObject({ activeCueId: 'c2', activeCueIndex: 1, master: 0.5 });
    near(rig.value(0), 0.1); // B: new target 0.2 x master 0.5
    near(rig.value(1), 0.8); // A: the programmer (0.8) followed the slot by key
    near(rig.value(2), 0.5); // C: new in the program, part of the active cue
    expect(rig.byte(1, 2)).toBe(26);
    expect(rig.byte(1, 1)).toBe(204);
    expect(rig.byte(1, 3)).toBe(128);
  });

  it('shows an edit of the active cue at once and leaves the other cues for their GO', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.pb.go('L');
    rig.step(0);
    near(rig.value(0), 0.5);
    // Editing cue 2 in place (a console "edit cue"): same ids, new values, a new version.
    const edited = v1();
    edited.version = 2;
    edited.cuelists = [
      cuelist('L', [cue('c1', { 0: 1 }), cue('c2', { 0: 0.9, 1: 0.3 }), cue('c3', { 0: 0.25 })]),
    ];
    rig.pb.loadProgram(edited);
    rig.step(20);
    expect(rig.state('L')).toMatchObject({ activeCueId: 'c2', activeCueIndex: 1 });
    near(rig.value(0), 0.9);
    near(rig.value(1), 0.3);
    // Cue 3 was edited too but is not live: it only shows when it is gone to.
    rig.pb.go('L');
    rig.step(0);
    rig.step(4000);
    near(rig.value(0), 0.25);
  });

  it('stays at the nearest index and reports when the active cue was deleted', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.pb.go('L');
    rig.step(0);
    const v2 = v1();
    v2.version = 2;
    v2.cuelists = [cuelist('L', [cue('c1', { 0: 1 }), cue('c3', { 0: 0.25 })])];
    rig.pb.loadProgram(v2);
    rig.step(20);
    expect(rig.state('L')).toMatchObject({ activeCueIndex: 1, activeCueId: 'c3' });
    near(rig.value(0), 0.25);
    expect(rig.notices.some((n) => /removed/.test(n))).toBe(true);
  });

  it('releases cuelists that no longer exist and keeps idle ones idle', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.step(0);
    const v2 = v1();
    v2.cuelists = [cuelist('M', [cue('m1', { 1: 1 })])];
    rig.pb.loadProgram(v2);
    rig.step(20);
    near(rig.value(0), 0);
    expect(rig.pb.getState('L')).toBeNull();
    expect(rig.state('M').activeCueIndex).toBe(-1);
  });

  it('reallocates for a larger slot count and publishes a new slot buffer', () => {
    const rig = createRig(1, v1());
    rig.step(0);
    const first = rig.pb.published;
    expect(first.length).toBe(2);
    const slots: ProgramSlot[] = [];
    for (let i = 0; i < 40; i++) slots.push(slot({ key: `x${i}/Dimmer`, address: i + 1 }));
    rig.pb.loadProgram(program(slots, [cuelist('L', [cue('c1', { 39: 1 })])], { version: 3 }));
    rig.step(0);
    expect(rig.pb.published.length).toBe(40);
    expect(rig.pb.published).not.toBe(first);
    rig.pb.go('L');
    rig.step(20);
    near(rig.value(39), 1);
    expect(rig.byte(1, 40)).toBe(255);
  });

  it('clears stale output bytes of slots that disappeared', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.step(0);
    expect(rig.byte(1, 1)).toBe(255);
    rig.pb.loadProgram(program([slot({ key: 'Z/Dimmer', address: 9 })], [], { version: 2 }));
    rig.step(20);
    expect(rig.byte(1, 1)).toBe(0);
  });

  it('rejects invalid programs without disturbing the running one', () => {
    const rig = createRig(1, v1());
    rig.pb.go('L');
    rig.step(0);
    const bad = v1();
    bad.cuelists = [cuelist('L', [cue('c1', { 5: 1 })])];
    expect(() => rig.pb.loadProgram(bad)).toThrow(RangeError);
    rig.step(20);
    near(rig.value(0), 1);
  });
});

describe('restoreCuelist (watchdog restart)', () => {
  it('resumes a cuelist on a cue without fading or cue events', () => {
    const rig = createRig(
      1,
      program(basic(), [
        cuelist('L', [cue('c1', { 0: 0.2 }), cue('c2', { 0: 0.9 }, { timing: { fadeSec: 5 } })]),
      ]),
    );
    rig.pb.restoreCuelist({ cuelistId: 'L', cueId: 'c2', cueIndex: 1 });
    rig.step(0);
    near(rig.value(0), 0.9);
    expect(rig.state('L')).toMatchObject({ activeCueId: 'c2', activeCueIndex: 1 });
    expect(rig.events).toEqual([]);
  });

  it('falls back to the index when the cue id is gone', () => {
    const rig = createRig(1, program(basic(), [cuelist('L', [cue('c1', { 0: 0.2 })])]));
    rig.pb.restoreCuelist({ cuelistId: 'L', cueId: 'gone', cueIndex: 5 });
    rig.step(0);
    expect(rig.state('L').activeCueId).toBe('c1');
  });
});

describe('reporting', () => {
  it('posts state on transitions and at most ~10 Hz while a fade runs, then goes quiet', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 2 } })]);
    rig.pb.go('L');
    rig.step(0);
    const afterGo = rig.states.length;
    expect(afterGo).toBe(1);
    rig.run(2000, 22.7);
    const during = rig.states.length - afterGo;
    expect(during).toBeGreaterThanOrEqual(15);
    expect(during).toBeLessThanOrEqual(25);
    rig.run(2100);
    const last = rig.states.at(-1)?.[0];
    expect(last?.progress).toBe(1);
    const settled = rig.states.length;
    rig.run(4000);
    expect(rig.states.length).toBe(settled);
  });

  it('emits cue started/completed events with wall-clock timestamps', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } })]);
    rig.pb.go('L');
    rig.step(0);
    rig.run(1500);
    expect(rig.events).toEqual([
      { kind: 'started', cuelistId: 'L', cueId: 'c1', at: 1_000_000, by: null, direct: false },
      { kind: 'completed', cuelistId: 'L', cueId: 'c1', at: 1_001_000, by: null, direct: false },
    ]);
  });

  it('skips computation entirely when nothing moves, and wakes up for commands', () => {
    const rig = single([cue('c1', { 0: 1 }, { timing: { fadeSec: 1 } })]);
    rig.pb.go('L');
    rig.step(0);
    rig.run(1500);
    rig.step(1600);
    expect(rig.pb.computedLastFrame).toBe(false);
    rig.pipeline.state.grandMaster = 0.5;
    rig.step(1620);
    expect(rig.pb.computedLastFrame).toBe(true);
    near(rig.value(0), 0.5);
  });
});
