import type {
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramEffect,
  ProgramSlot,
  ProgramTiming,
} from '@beacon/engine';

/**
 * Realistic playback workload for the engine benchmark (SPEC §5.6): every universe is full of
 * fixtures, three cuelists crossfade the whole rig at the same time and never stop.
 *
 * Per universe (512 channels):
 * - 24 moving heads x 11 channels: Dimmer, Pan (16 bit), Tilt (16 bit), R, G, B, W, Zoom, Gobo
 *   (a discrete "snap" slot) = 9 slots each;
 * - 62 RGBW pars x 4 channels without a real dimmer: a virtual dimmer plus 4 emitter slots
 *   (`scaledBy`) = 5 slots each.
 * That is 526 slots per universe (about 33,700 at 64 universes).
 *
 * Cuelists (all cues are full looks with pseudo-random values, deterministic):
 * - `A` (priority 0, HTP): the whole rig, two cues, 3 s eased fades, auto-looping (follow 0 + wrap);
 * - `B` (priority 0, HTP): the whole rig, two cues, 4 s fades, positions move for 6 s;
 * - `C` (priority 1, LTP): positions and colours of the moving heads only, 5 s fades.
 * Pans and tilts move for longer than the intensity fades so every list is fading all the time.
 *
 * Loaded inside the benchmark's main thread (not in the engine worker), so ordinary TypeScript
 * is fine, but keep it dependency-free.
 */

export const HEADS_PER_UNIVERSE = 24;
export const PARS_PER_UNIVERSE = 62;
export const SLOTS_PER_UNIVERSE = HEADS_PER_UNIVERSE * 9 + PARS_PER_UNIVERSE * 5;

/** xorshift32 -> [0, 1), deterministic across runs. */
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

function slotOf(
  fixtureId: string,
  attribute: string,
  fields: Partial<ProgramSlot> & Pick<ProgramSlot, 'category'>,
): ProgramSlot {
  return {
    key: `${fixtureId}/${attribute}`,
    fixtureId,
    attribute,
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

export function buildSlots(universes: number): ProgramSlot[] {
  const slots: ProgramSlot[] = [];
  for (let u = 1; u <= universes; u++) {
    let address = 1;
    for (let h = 0; h < HEADS_PER_UNIVERSE; h++) {
      const id = `u${u}h${h}`;
      slots.push(
        slotOf(id, 'Dimmer', {
          category: 'Intensity',
          intensity: true,
          universe: u,
          address: address++,
        }),
      );
      slots.push(
        slotOf(id, 'Pan', {
          category: 'Position',
          universe: u,
          address,
          resolution: 16,
          invert: h % 2 === 1,
        }),
      );
      address += 2;
      slots.push(
        slotOf(id, 'Tilt', { category: 'Position', universe: u, address, resolution: 16 }),
      );
      address += 2;
      for (const emitter of ['R', 'G', 'B', 'W']) {
        slots.push(
          slotOf(id, `ColorAdd_${emitter}`, { category: 'Color', universe: u, address: address++ }),
        );
      }
      slots.push(slotOf(id, 'Zoom', { category: 'Beam', universe: u, address: address++ }));
      slots.push(
        slotOf(id, 'Gobo1', { category: 'Beam', snap: true, universe: u, address: address++ }),
      );
    }
    for (let p = 0; p < PARS_PER_UNIVERSE; p++) {
      const id = `u${u}p${p}`;
      const virtual = slots.length;
      slots.push(
        slotOf(id, 'Dimmer', {
          category: 'Intensity',
          intensity: true,
          universe: 0,
          address: 0,
          curve: p % 3 === 0 ? 1 : 0,
        }),
      );
      for (const emitter of ['R', 'G', 'B', 'W']) {
        slots.push(
          slotOf(id, `ColorAdd_${emitter}`, {
            category: 'Color',
            universe: u,
            address: address++,
            scaledBy: virtual,
          }),
        );
      }
    }
  }
  return slots;
}

function timing(seconds: number, moveSeconds: number): ProgramTiming {
  return {
    fadeInSec: seconds,
    delayInSec: 0,
    fadeOutSec: seconds,
    delayOutSec: 0,
    byCategory: { Position: { fadeSec: moveSeconds, delaySec: 0 } },
    curve: 'ease',
  };
}

function look(
  id: string,
  slots: ProgramSlot[],
  include: (slot: ProgramSlot) => boolean,
  random: () => number,
  fadeSeconds: number,
  moveSeconds: number,
): ProgramCue {
  const indexes: number[] = [];
  const values: number[] = [];
  slots.forEach((slot, index) => {
    if (!include(slot)) return;
    indexes.push(index);
    let v = random();
    if (slot.intensity && v < 0.2) v = 0;
    if (slot.snap) v = Math.floor(v * 5) / 4;
    values.push(v);
  });
  return {
    id,
    number: id,
    name: id,
    slots: Int32Array.from(indexes),
    values: Float32Array.from(values),
    timing: timing(fadeSeconds, moveSeconds),
    // Every cue follows the previous one immediately: with `wrap` the list loops forever.
    trigger: { kind: 'follow', waitSec: 0 },
    link: null,
    markEnabled: true,
    effects: [],
  };
}

function list(
  id: string,
  slots: ProgramSlot[],
  seed: number,
  fadeSeconds: number,
  moveSeconds: number,
  options: Partial<ProgramCuelist>,
  include: (slot: ProgramSlot) => boolean = () => true,
): ProgramCuelist {
  const random = rng(seed);
  return {
    id,
    number: 1,
    name: id,
    priority: 0,
    intensityMerge: 'HTP',
    unrecordedFixtures: 'release',
    releaseTimeSec: 2,
    wrap: true,
    masterLevel: 1,
    cues: [
      look(`${id}1`, slots, include, random, fadeSeconds, moveSeconds),
      look(`${id}2`, slots, include, random, fadeSeconds, moveSeconds),
    ],
    ...options,
  };
}

export const SCENARIO_CUELISTS = ['A', 'B', 'C'] as const;

function effectOf(
  id: string,
  entries: number[],
  fields: Partial<ProgramEffect>,
  spread: number,
): ProgramEffect {
  const n = entries.length;
  return {
    id,
    kind: 'waveform',
    waveform: 0,
    shape: 0,
    rate: { mode: 'hz', hz: 0.5 },
    size: 0.5,
    offset: 0,
    mode: 'relative',
    duty: 0.5,
    fadeInSec: 0.5,
    fadeOutSec: 0.5,
    slots: Int32Array.from(entries),
    // Spread the phases over the fixtures (a chase running along the rig).
    phases: Float32Array.from(
      entries,
      (_, i) => (Math.floor(i / spread) / Math.max(1, n / spread)) % 1,
    ),
    roles: new Uint8Array(n),
    steps: 0,
    stepValues: new Float32Array(0),
    stepFade: 0,
    ...fields,
  };
}

/**
 * The effects of `--effects`: a dimmer sine across every fixture, a colour chase over the RGB
 * emitters of the pars (4 colours, tempo-locked, half fade) and a circle on every moving head.
 * Every cue of every cuelist carries all three (same ids, so they run on across cues): the
 * worst case of three cuelists each running the full set.
 */
export function buildEffects(slots: ProgramSlot[]): ProgramEffect[] {
  const dimmers: number[] = [];
  const rgb: number[] = [];
  const axes: number[] = [];
  const roles: number[] = [];
  const pans = new Map<string, number>();
  slots.forEach((slot, s) => {
    if (slot.attribute === 'Dimmer') dimmers.push(s);
    else if (slot.fixtureId.includes('p') && /^ColorAdd_[RGB]$/.test(slot.attribute)) rgb.push(s);
    else if (slot.attribute === 'Pan') pans.set(slot.fixtureId, s);
    else if (slot.attribute === 'Tilt') {
      axes.push(pans.get(slot.fixtureId) as number, s);
      roles.push(1, 2);
    }
  });
  const colours = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [1, 1, 0],
  ];
  const stepValues = Float32Array.from(
    { length: rgb.length * colours.length },
    (_, i) =>
      (colours[i % colours.length] as number[])[Math.floor(i / colours.length) % 3] as number,
  );
  return [
    effectOf('dim-sine', dimmers, { waveform: 0, size: 0.6 }, 1),
    effectOf(
      'rgb-chase',
      rgb,
      {
        kind: 'chase',
        mode: 'absolute',
        rate: { mode: 'tempo', multiplier: 0.5 },
        steps: colours.length,
        stepValues,
        stepFade: 0.5,
        duty: 1,
      },
      3,
    ),
    effectOf(
      'head-circle',
      axes,
      {
        kind: 'shape',
        shape: 0,
        size: 0.4,
        rate: { mode: 'hz', hz: 0.25 },
        roles: Uint8Array.from(roles),
      },
      2,
    ),
  ];
}

export interface PlaybackProgramOptions {
  /** Every cue also carries the effects of `buildEffects`. */
  effects?: boolean;
}

export function buildPlaybackProgram(
  universes: number,
  options: PlaybackProgramOptions = {},
): PlaybackProgram {
  const slots = buildSlots(universes);
  const headLook = (slot: ProgramSlot): boolean =>
    slot.fixtureId.includes('h') && (slot.category === 'Position' || slot.category === 'Color');
  const cuelists = [
    list('A', slots, 0xa11ce, 3, 3, {}),
    list('B', slots, 0xb0b, 4, 6, {}),
    list('C', slots, 0xc0ffee, 5, 5, { priority: 1, intensityMerge: 'LTP' }, headLook),
  ];
  if (options.effects) {
    const effects = buildEffects(slots);
    for (const cuelist of cuelists) for (const cue of cuelist.cues) cue.effects = effects;
  }
  return { version: 1, slots, cuelists, settings: { backTimeSec: null, snapAt: 0 } };
}
