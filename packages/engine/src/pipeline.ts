import { InputLayer } from './input.js';
import type { InputEvent, InputLayerConfig } from './input.js';
import { PlaybackEngine } from './playback.js';
import type { PlaybackOptions } from './playback.js';
import { CHANNELS_PER_UNIVERSE } from './shared.js';

/**
 * The per-frame merge pipeline (SPEC §5.1).
 *
 *   defaults -> cuelists -> programmer -> parked -> masters -> virtualDimmer -> outputTransform
 *   -> encode -> input -> testLayer
 *
 * The first seven stages work on normalized per-slot values inside {@link PlaybackEngine}
 * (`state.playback`); `encode` writes 8/16/24-bit big-endian values into the private `base`
 * universe buffers. `input` merges external DMX (sACN / Art-Net / USB, see `input.ts`) with the
 * encoded result; it leaves `base` alone and selects the buffer `testLayer` commits
 * (`state.frameSource`). `testLayer` is the last stage: it copies that buffer to the shared
 * output buffers and overlays the raw DMX test channels, so a channel test wins over everything
 * (cuelists, programmer, parked values, masters, blackout, external input). It also computes the
 * per-universe dirty flags by comparing against what the output already held.
 *
 * Every stage is a plain function over {@link PipelineState}, which owns only preallocated
 * typed arrays. Nothing in `Pipeline.run` allocates, so the frame loop produces no garbage.
 * Later milestones insert stages (FX) with {@link Pipeline.insertBefore}; the stage order is
 * the merge order. Stages appended after `testLayer` (the benchmark's synthetic load) write
 * straight into `output`.
 *
 * Time is passed in (`run(timeMs)` / `state.timeMs`): the pipeline never reads a clock, so
 * tests drive it with a virtual one.
 *
 * Universes are 1-based in the public API and 0-based in the flat arrays
 * (`index = (universe - 1) * 512 + (channel - 1)`).
 */

export interface PipelineStage {
  readonly name: string;
  run(state: PipelineState): void;
}

/** Settings of the external input layer (see `InputLayer`). */
export interface PipelineInputOptions {
  config?: InputLayerConfig;
  onEvent?: (event: InputEvent) => void;
}

export class PipelineState {
  readonly universeCount: number;
  readonly channelCount: number;

  /** Frame time in ms (scheduler clock) of the frame being computed. */
  timeMs = 0;

  /** Slot-based playback (cuelists, programmer, parked, masters, encode). */
  readonly playback: PlaybackEngine;
  /** Encoded slot output of all universes (private; the `testLayer` stage commits it). */
  readonly base: Uint8Array;

  /**
   * What `testLayer` commits: `base`, or the input layer's merged buffer while external input is
   * active. Set by the `input` stage every frame.
   */
  frameSource: Uint8Array;

  /** External input merge layer (`setInput` / `clearInput`). */
  readonly input: InputLayer;

  /** Test layer: forced raw DMX byte per channel, valid where `testActive[i] === 1`. */
  readonly testValues: Uint8Array;
  readonly testActive: Uint8Array;
  testActiveCount = 0;

  /** Grand Master (0..1) and Blackout scale every intensity slot, including virtual ones. */
  grandMaster = 1;
  blackout = false;

  /** Flat output of all universes; in the engine this is a view of the SharedArrayBuffer. */
  readonly output: Uint8Array;

  /** Dirty tracking: `dirty[u - 1] === 1` when universe `u` changed in the last `run`. */
  readonly dirty: Uint8Array;
  dirtyCount = 0;

  constructor(
    universeCount: number,
    output?: Uint8Array,
    playbackOptions?: PlaybackOptions,
    inputOptions?: PipelineInputOptions,
  ) {
    this.universeCount = universeCount;
    this.channelCount = universeCount * CHANNELS_PER_UNIVERSE;
    if (output && output.length !== this.channelCount) {
      throw new RangeError(`output must hold ${this.channelCount} bytes, got ${output.length}`);
    }
    this.base = new Uint8Array(this.channelCount);
    this.testValues = new Uint8Array(this.channelCount);
    this.testActive = new Uint8Array(this.channelCount);
    this.output = output ?? new Uint8Array(this.channelCount);
    this.dirty = new Uint8Array(universeCount);
    this.playback = new PlaybackEngine(universeCount, this.base, playbackOptions);
    this.frameSource = this.base;
    this.input = new InputLayer(universeCount, this.playback, inputOptions?.config);
    if (inputOptions?.onEvent) this.input.onEvent = inputOptions.onEvent;
  }

  /** Force a raw DMX byte to `value` (0-255), or release it with `null`. */
  setTestChannel(universe: number, channel: number, value: number | null): void {
    const index = this.indexOf(universe, channel);
    if (value === null) {
      if (this.testActive[index] === 1) {
        this.testActive[index] = 0;
        this.testActiveCount--;
      }
      this.testValues[index] = 0;
      return;
    }
    if (this.testActive[index] === 0) {
      this.testActive[index] = 1;
      this.testActiveCount++;
    }
    this.testValues[index] = value;
  }

  /** Combined Grand Master x Blackout factor. */
  get masterScale(): number {
    return this.blackout ? 0 : this.grandMaster;
  }

  private indexOf(universe: number, channel: number): number {
    if (!Number.isInteger(universe) || universe < 1 || universe > this.universeCount) {
      throw new RangeError(`universe ${universe} out of range 1..${this.universeCount}`);
    }
    if (!Number.isInteger(channel) || channel < 1 || channel > CHANNELS_PER_UNIVERSE) {
      throw new RangeError(`channel ${channel} out of range 1..${CHANNELS_PER_UNIVERSE}`);
    }
    return (universe - 1) * CHANNELS_PER_UNIVERSE + (channel - 1);
  }
}

/** Stage 1: apply queued playback commands/timers for this frame, start from slot defaults. */
export const defaultsStage: PipelineStage = {
  name: 'defaults',
  run(state) {
    const pb = state.playback;
    pb.frameT = state.timeMs;
    pb.scale = state.masterScale;
    pb.stageDefaults();
  },
};

/** Stage 2: active cuelists, merged by priority (HTP/LTP). */
export const cuelistsStage: PipelineStage = {
  name: 'cuelists',
  run(state) {
    state.playback.stageCuelists();
  },
};

/** Stage 3: the programmer overrides cuelists for the slots it holds. */
export const programmerStage: PipelineStage = {
  name: 'programmer',
  run(state) {
    state.playback.stageProgrammer();
  },
};

/** Stage 4: parked values pin slots absolutely. */
export const parkedStage: PipelineStage = {
  name: 'parked',
  run(state) {
    state.playback.stageParked();
  },
};

/** Stage 5: Grand Master x Blackout on all intensity slots; publishes the slot values. */
export const mastersStage: PipelineStage = {
  name: 'masters',
  run(state) {
    state.playback.stageMasters();
  },
};

/** Stage 6: virtual dimmer (`scaledBy`) multiplies emitter slots. */
export const virtualDimmerStage: PipelineStage = {
  name: 'virtualDimmer',
  run(state) {
    state.playback.stageVirtualDimmer();
  },
};

/** Stage 7: pan/tilt offset, clamp, invert and dimmer curves. */
export const outputTransformStage: PipelineStage = {
  name: 'outputTransform',
  run(state) {
    state.playback.stageOutputTransform();
  },
};

/** Stage 8: 8/16/24-bit big-endian encode into the private `base` buffers. */
export const encodeStage: PipelineStage = {
  name: 'encode',
  run(state) {
    state.playback.stageEncode();
  },
};

/**
 * Stage 9: external input (SPEC 8.2). Merges raw sACN / Art-Net / USB DMX with the encoded
 * output according to each source's mode (htp / ltp / priority); see `InputLayer`. Does not
 * touch `base`: it selects the buffer the next stage commits.
 */
export const inputStage: PipelineStage = {
  name: 'input',
  run(state) {
    state.input.run(state);
  },
};

/**
 * Stage 10: commit to the output buffers with the raw DMX test layer on top (a forced channel
 * wins over everything) and track which universes actually changed since the previous frame.
 * Skips nothing: the loop is a single pass over the output bytes.
 */
export const testLayerStage: PipelineStage = {
  name: 'testLayer',
  run(state) {
    const { output, dirty, testValues, testActive } = state;
    const base = state.frameSource;
    dirty.fill(0);
    let dirtyCount = 0;
    const withTest = state.testActiveCount > 0;
    for (let u = 0; u < state.universeCount; u++) {
      const start = u * CHANNELS_PER_UNIVERSE;
      const end = start + CHANNELS_PER_UNIVERSE;
      let changed = false;
      if (withTest) {
        for (let i = start; i < end; i++) {
          const byte = testActive[i] === 1 ? (testValues[i] as number) : (base[i] as number);
          if (output[i] !== byte) {
            output[i] = byte;
            changed = true;
          }
        }
      } else {
        for (let i = start; i < end; i++) {
          const byte = base[i] as number;
          if (output[i] !== byte) {
            output[i] = byte;
            changed = true;
          }
        }
      }
      if (changed) {
        dirty[u] = 1;
        dirtyCount++;
      }
    }
    state.dirtyCount = dirtyCount;
  },
};

export class Pipeline {
  readonly state: PipelineState;
  /** Ordered stages. Mutate only during setup, never while frames are running. */
  readonly stages: PipelineStage[];

  constructor(
    universeCount: number,
    output?: Uint8Array,
    playbackOptions?: PlaybackOptions,
    inputOptions?: PipelineInputOptions,
  ) {
    this.state = new PipelineState(universeCount, output, playbackOptions, inputOptions);
    this.stages = [
      defaultsStage,
      cuelistsStage,
      programmerStage,
      parkedStage,
      mastersStage,
      virtualDimmerStage,
      outputTransformStage,
      encodeStage,
      inputStage,
      testLayerStage,
    ];
  }

  /** Insert a stage before the named one. */
  insertBefore(name: string, stage: PipelineStage): void {
    const at = this.stages.findIndex((s) => s.name === name);
    if (at < 0) throw new Error(`no pipeline stage named ${name}`);
    this.stages.splice(at, 0, stage);
  }

  /** Add a stage after every existing one (i.e. after `testLayer`; it may edit `output`). */
  append(stage: PipelineStage): void {
    this.stages.push(stage);
  }

  /** Run all stages in order for frame time `timeMs`. Allocation-free. */
  run(timeMs?: number): void {
    if (timeMs !== undefined) this.state.timeMs = timeMs;
    const stages = this.stages;
    for (let i = 0; i < stages.length; i++) (stages[i] as PipelineStage).run(this.state);
  }
}
