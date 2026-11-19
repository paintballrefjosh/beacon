import type {
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramEffect,
  ProgramSlot,
} from '@beacon/core';
import { Pipeline } from './pipeline.js';

/**
 * JIT warm-up for the frame loop. V8 runs the pipeline stages, cue transitions and program
 * preparation as unoptimized code for their first thousands of iterations; on a big rig that
 * shows up as slow first frames after a program load (tens of milliseconds) and as slow first
 * cue transitions. {@link warmUpPlayback} runs a small synthetic show (moving heads and RGB pars
 * with a virtual dimmer, three cuelists that crossfade and loop, marks, programmer, parked
 * values, a reload) through a throwaway {@link Pipeline} on a virtual clock, so the engine's
 * code is already optimized when the real program arrives. It touches no shared state, outputs
 * nothing and runs once per process (a few tens of milliseconds, before the frame loop starts).
 */

let warmed = false;

const HEADS = 6;
const PARS = 14;

function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

function slotOf(key: string, fields: Partial<ProgramSlot>): ProgramSlot {
  const [fixtureId = key, attribute = 'Dimmer'] = key.split('/');
  return {
    key,
    fixtureId,
    attribute,
    category: 'Color',
    universe: 1,
    address: 1,
    resolution: 8,
    default: 0,
    intensity: false,
    snap: false,
    invert: false,
    offset: 0,
    curve: 0,
    scaledBy: -1,
    ...fields,
  };
}

function buildProgram(universes: number, version: number): PlaybackProgram {
  const slots: ProgramSlot[] = [];
  for (let u = 1; u <= universes; u++) {
    let address = 1;
    for (let h = 0; h < HEADS; h++) {
      const id = `u${u}h${h}`;
      slots.push(
        slotOf(`${id}/Dimmer`, { category: 'Intensity', intensity: true, universe: u, address }),
        slotOf(`${id}/Pan`, {
          category: 'Position',
          universe: u,
          address: address + 1,
          resolution: 16,
          invert: h % 2 === 1,
          offset: h % 3 === 0 ? 0.05 : 0,
        }),
        slotOf(`${id}/Tilt`, {
          category: 'Position',
          universe: u,
          address: address + 3,
          resolution: 16,
        }),
        slotOf(`${id}/ColorAdd_R`, { universe: u, address: address + 5 }),
        slotOf(`${id}/ColorAdd_G`, { universe: u, address: address + 6 }),
        slotOf(`${id}/Zoom`, { category: 'Beam', universe: u, address: address + 7 }),
        slotOf(`${id}/Gobo1`, { category: 'Beam', snap: true, universe: u, address: address + 8 }),
      );
      address += 9;
    }
    for (let p = 0; p < PARS; p++) {
      const id = `u${u}p${p}`;
      const virtual = slots.length;
      slots.push(
        slotOf(`${id}/Dimmer`, {
          category: 'Intensity',
          intensity: true,
          universe: 0,
          address: 0,
          curve: p % 3 === 0 ? 1 : 0,
        }),
      );
      for (const emitter of ['R', 'G', 'B']) {
        slots.push(
          slotOf(`${id}/ColorAdd_${emitter}`, {
            universe: u,
            address: address++,
            scaledBy: virtual,
          }),
        );
      }
    }
  }
  const look = (
    id: string,
    random: () => number,
    fadeSec: number,
    include: (slot: ProgramSlot) => boolean,
  ): ProgramCue => {
    const indexes: number[] = [];
    const values: number[] = [];
    slots.forEach((slot, index) => {
      if (!include(slot)) return;
      indexes.push(index);
      let v = random();
      if (slot.intensity && v < 0.25) v = 0;
      if (slot.snap) v = Math.floor(v * 5) / 4;
      values.push(v);
    });
    return {
      id,
      number: id,
      name: id,
      slots: Int32Array.from(indexes),
      values: Float32Array.from(values),
      timing: {
        fadeInSec: fadeSec,
        delayInSec: 0,
        fadeOutSec: fadeSec,
        delayOutSec: 0,
        byCategory: { Position: { fadeSec: fadeSec * 1.5, delaySec: 0 } },
        curve: 'ease',
      },
      trigger: { kind: 'follow', waitSec: 0 },
      link: null,
      markEnabled: true,
      effects: [],
    };
  };
  const list = (
    id: string,
    seed: number,
    fadeSec: number,
    options: Partial<ProgramCuelist>,
    include: (slot: ProgramSlot) => boolean = () => true,
  ): ProgramCuelist => {
    const random = rng(seed);
    return {
      id,
      number: 1,
      name: id,
      priority: 0,
      intensityMerge: 'HTP',
      unrecordedFixtures: 'release',
      releaseTimeSec: 0.2,
      wrap: true,
      masterLevel: 1,
      cues: [
        look(`${id}1`, random, fadeSec, include),
        look(`${id}2`, random, fadeSec, include),
        look(`${id}3`, random, fadeSec, include),
      ],
      ...options,
    };
  };
  const cuelists = [
    list('A', 1, 0.15, {}),
    list('B', 2, 0.2, {}),
    list('C', 3, 0.25, { priority: 1, intensityMerge: 'LTP' }, (s) => s.category === 'Position'),
    list('D', 4, 0.1, { unrecordedFixtures: 'hold' }, (s) => s.fixtureId.includes('p')),
  ];
  // Effects on lists A and B (same ids in every cue: they continue across GO; B's second cue
  // changes the rate, which exercises the phase-preserving path).
  const fast = warmupEffects(slots, 2);
  for (const cuelist of cuelists) {
    if (cuelist.id !== 'A' && cuelist.id !== 'B') continue;
    cuelist.cues.forEach((cue, i) => {
      cue.effects = cuelist.id === 'B' && i === 1 ? fast : warmupEffects(slots, 1);
    });
  }
  return { version, slots, cuelists, settings: { backTimeSec: null, snapAt: 0 } };
}

/** One effect over `entries` slots with phases spread over the cycle. */
function warmupEffect(
  id: string,
  entries: number[],
  fields: Partial<ProgramEffect>,
  hz: number,
): ProgramEffect {
  return {
    id,
    kind: 'waveform',
    waveform: 0,
    shape: 0,
    rate: { mode: 'hz', hz },
    size: 0.4,
    offset: 0,
    mode: 'relative',
    duty: 0.5,
    fadeInSec: 0.05,
    fadeOutSec: 0.05,
    slots: Int32Array.from(entries),
    phases: Float32Array.from(entries, (_, i) => i / Math.max(1, entries.length)),
    roles: new Uint8Array(entries.length),
    steps: 0,
    stepValues: new Float32Array(0),
    stepFade: 0,
    ...fields,
  };
}

/** A dimmer wave, a circle on pan/tilt, a colour chase, a random and a tempo-locked wave. */
function warmupEffects(slots: ProgramSlot[], hz: number): ProgramEffect[] {
  const dimmers: number[] = [];
  const pans: number[] = [];
  const tilts: number[] = [];
  const reds: number[] = [];
  slots.forEach((slot, s) => {
    if (slot.attribute === 'Dimmer') dimmers.push(s);
    else if (slot.attribute === 'Pan') pans.push(s);
    else if (slot.attribute === 'Tilt') tilts.push(s);
    else if (slot.attribute === 'ColorAdd_R') reds.push(s);
  });
  const axes: number[] = [];
  const roles: number[] = [];
  for (let i = 0; i < pans.length; i++) {
    axes.push(pans[i] as number, tilts[i] as number);
    roles.push(1, 2);
  }
  return [
    warmupEffect('dim', dimmers, { waveform: 0 }, hz),
    warmupEffect('circle', axes, { kind: 'shape', shape: 0, roles: Uint8Array.from(roles) }, hz),
    warmupEffect(
      'chase',
      reds,
      {
        kind: 'chase',
        mode: 'absolute',
        steps: 3,
        stepFade: 0.5,
        stepValues: Float32Array.from({ length: reds.length * 3 }, (_, i) => (i % 3) / 2),
      },
      hz,
    ),
    warmupEffect('rand', reds, { waveform: 6 }, hz),
    warmupEffect('beat', pans, { waveform: 1, rate: { mode: 'tempo', multiplier: 1 } }, hz),
  ];
}

/** Exercise the playback pipeline once per process so V8 has optimized it. Idempotent. */
export function warmUpPlayback(): void {
  if (warmed) return;
  warmed = true;
  try {
    const universes = 2;
    const pipeline = new Pipeline(universes);
    const pb = pipeline.state.playback;
    const frameMs = 1000 / 44;
    let t = 1000;
    const frames = (count: number): void => {
      for (let i = 0; i < count; i++) pipeline.run((t += frameMs));
    };
    const first = buildProgram(universes, 1);
    pb.loadProgram(first);
    frames(2);
    for (const id of ['A', 'B', 'C', 'D']) pb.go(id);
    frames(120);
    const some = Int32Array.of(0, 1, 2, 3);
    pb.setProgrammer({ slots: some, values: Float32Array.of(1, 0.5, 0.5, 0.2) }, 0.1);
    pb.setParked({ slots: Int32Array.of(4), values: Float32Array.of(0.3) });
    pb.setCuelistMaster('A', 0.5);
    pb.setTempo(128);
    pb.tapBeat();
    pb.setProgrammerEffects(
      warmupEffects(first.slots, 1)
        .slice(0, 3)
        .map((e) => ({
          ...e,
          id: `p${e.id}`,
        })),
    );
    frames(20);
    pb.tapBeat();
    pb.setProgrammerEffects([]);
    pb.clearProgrammer(0.1);
    pb.back('B');
    pb.go('A');
    frames(30);
    // Reload with active lists (twice: the second applies on top of a reloaded state).
    for (let version = 2; version < 4; version++) {
      pb.loadProgram(buildProgram(universes, version));
      frames(8);
    }
    pb.release('A');
    pb.releaseAll(0.1);
    frames(20);
    pb.go('A');
    frames(60);
    pipeline.state.setTestChannel(1, 1, 255);
    pipeline.state.grandMaster = 0.5;
    frames(10);
  } catch {
    // Warm-up is best effort; the real engine reports real problems.
  }
}
