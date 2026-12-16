import type {
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramEffect,
  ProgramSettings,
  ProgramSlot,
  ProgramTiming,
  SlotValues,
} from '@beacon/core';
import { Pipeline } from '../src/index.js';
import type { CueEvent, CuelistRuntimeState } from '../src/index.js';

/** Hand-built `PlaybackProgram` pieces for tests (the real compiler lives in `@beacon/core`). */

export function slot(spec: Partial<ProgramSlot> & { key: string }): ProgramSlot {
  const [fixtureId = spec.key, attribute = 'Dimmer'] = spec.key.split('/');
  return {
    fixtureId,
    attribute,
    category: attribute === 'Dimmer' ? 'Intensity' : 'Color',
    universe: 1,
    address: 1,
    resolution: 8,
    default: 0,
    intensity: attribute === 'Dimmer',
    snap: false,
    invert: false,
    offset: 0,
    curve: 0,
    scaledBy: -1,
    ...spec,
  };
}

export function timing(spec: Partial<ProgramTiming> = {}): ProgramTiming {
  return {
    fadeSec: 0,
    curve: 'linear',
    ...spec,
  };
}

/** A cue from `{ slotIndex: value }`. */
export function cue(
  id: string,
  values: Record<number, number>,
  options: Partial<Omit<ProgramCue, 'id' | 'slots' | 'values' | 'timing'>> & {
    timing?: Partial<ProgramTiming>;
  } = {},
): ProgramCue {
  const entries = Object.entries(values)
    .map(([k, v]) => [Number(k), v] as const)
    .sort((a, b) => a[0] - b[0]);
  const { timing: t, ...rest } = options;
  return {
    id,
    number: id,
    name: id,
    slots: Int32Array.from(entries.map((e) => e[0])),
    values: Float32Array.from(entries.map((e) => e[1])),
    timing: timing(t),
    trigger: { kind: 'go' },
    link: null,
    markEnabled: true,
    effects: [],
    ...rest,
  };
}

export function cuelist(
  id: string,
  cues: ProgramCue[],
  options: Partial<Omit<ProgramCuelist, 'id' | 'cues'>> = {},
): ProgramCuelist {
  return {
    id,
    number: 1,
    name: id,
    priority: 0,
    intensityMerge: 'HTP',
    unrecordedFixtures: 'release',
    releaseTimeSec: 2,
    wrap: false,
    backFromFirst: 'stay',
    masterLevel: 1,
    autoPlay: false,
    effectSync: 'tempo',
    cues,
    ...options,
  };
}

export function program(
  slots: ProgramSlot[],
  cuelists: ProgramCuelist[],
  options: { settings?: Partial<ProgramSettings>; version?: number } = {},
): PlaybackProgram {
  return {
    version: options.version ?? 1,
    slots,
    cuelists,
    settings: { backTimeSec: null, backFromFirst: 'stay', snapAt: 0, ...options.settings },
  };
}

/**
 * A compiled effect over `slots` (every entry with phase 0 unless `phases` is given).
 * Defaults: a relative sine at 1 Hz, size 1, no fades.
 */
export function effect(
  id: string,
  slots: number[],
  options: Partial<Omit<ProgramEffect, 'id' | 'slots'>> = {},
): ProgramEffect {
  return {
    id,
    kind: 'waveform',
    waveform: 0,
    shape: 0,
    rate: { mode: 'hz', hz: 1 },
    size: 1,
    offset: 0,
    mode: 'relative',
    duty: 0.5,
    fadeInSec: 0,
    fadeOutSec: 0,
    slots: Int32Array.from(slots),
    phases: new Float32Array(slots.length),
    roles: new Uint8Array(slots.length),
    steps: 0,
    stepValues: new Float32Array(0),
    stepFade: 0,
    ...options,
  };
}

/** An absolute, constant effect: holds `value` on every slot (square, duty 1, size = value). */
export function holdEffect(
  id: string,
  slots: number[],
  value: number,
  options: Partial<Omit<ProgramEffect, 'id' | 'slots'>> = {},
): ProgramEffect {
  return effect(id, slots, { mode: 'absolute', waveform: 2, duty: 1, size: value, ...options });
}

export function slotValues(values: Record<number, number>): SlotValues {
  const entries = Object.entries(values).map(([k, v]) => [Number(k), v] as const);
  return {
    slots: Int32Array.from(entries.map((e) => e[0])),
    values: Float32Array.from(entries.map((e) => e[1])),
  };
}

/** A pipeline with a virtual clock: `step(ms)` runs one frame at that time. */
export function createRig(universeCount = 1, prog?: PlaybackProgram) {
  const states: CuelistRuntimeState[][] = [];
  const tempos: { bpm: number; beatPhase: number }[] = [];
  const events: CueEvent[] = [];
  const notices: string[] = [];
  const pipeline = new Pipeline(universeCount, undefined, {
    onPlayback: (s, _version, tempo) => {
      states.push(s);
      tempos.push(tempo);
    },
    onCueEvent: (e) => events.push(e),
    onNotice: (m) => notices.push(m),
    wallOffsetMs: 1_000_000,
  });
  const pb = pipeline.state.playback;
  if (prog) pb.loadProgram(prog);
  let last = 0;
  return {
    pipeline,
    pb,
    output: pipeline.state.output,
    states,
    tempos,
    events,
    notices,
    /** Run one frame at virtual time `ms` (milliseconds). */
    step(ms: number): void {
      last = ms;
      pipeline.run(ms);
    },
    /** Run frames every `frameMs` from the last time up to and including `toMs`. */
    run(toMs: number, frameMs = 20): void {
      for (let t = last + frameMs; t <= toMs + 1e-9; t += frameMs) {
        last = t;
        pipeline.run(t);
      }
      if (last < toMs - 1e-9) {
        last = toMs;
        pipeline.run(toMs);
      }
    },
    /** Normalized (post-master) value of a slot, as published to the host. */
    value(slotIndex: number): number {
      return pb.published[slotIndex] as number;
    },
    byte(universe: number, channel: number): number {
      return pipeline.state.output[(universe - 1) * 512 + channel - 1] as number;
    },
    state(cuelistId: string): CuelistRuntimeState {
      const s = pb.getState(cuelistId, last);
      if (!s) throw new Error(`no cuelist ${cuelistId}`);
      return s;
    },
  };
}
