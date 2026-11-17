import { CHANNELS_PER_UNIVERSE } from './shared.js';

/**
 * The per-frame merge pipeline (SPEC §5.1, M1 subset).
 *
 *   defaults -> testLayer -> masters -> encode
 *
 * Every stage is a plain function over {@link PipelineState}, which owns only preallocated
 * typed arrays. Nothing in `Pipeline.run` allocates, so the frame loop produces no garbage.
 * Later milestones insert stages (cuelists, programmer, parked values, FX, output transform)
 * with {@link Pipeline.insertBefore}; the stage order is the merge order.
 *
 * Universes are 1-based in the public API and 0-based in the flat arrays
 * (`index = (universe - 1) * 512 + (channel - 1)`).
 */

export interface PipelineStage {
  readonly name: string;
  run(state: PipelineState): void;
}

export class PipelineState {
  readonly universeCount: number;
  readonly channelCount: number;

  /** Profile defaults per channel (all zero until fixtures/patch exist). */
  readonly defaults: Float32Array;
  /** Working values; each stage reads and rewrites it. */
  readonly work: Float32Array;

  /** Test layer: forced value per channel, valid where `testActive[i] === 1`. */
  readonly testValues: Uint8Array;
  readonly testActive: Uint8Array;
  testActiveCount = 0;

  /** `intensityMask[i] === 1` marks channel `i` as an intensity channel (scaled by masters). */
  readonly intensityMask: Uint8Array;
  grandMaster = 1;
  blackout = false;

  /** Flat output of all universes; in the engine this is a view of the SharedArrayBuffer. */
  readonly output: Uint8Array;

  /** Dirty tracking: `dirty[u - 1] === 1` when universe `u` changed in the last `run`. */
  readonly dirty: Uint8Array;
  dirtyCount = 0;

  constructor(universeCount: number, output?: Uint8Array) {
    this.universeCount = universeCount;
    this.channelCount = universeCount * CHANNELS_PER_UNIVERSE;
    if (output && output.length !== this.channelCount) {
      throw new RangeError(`output must hold ${this.channelCount} bytes, got ${output.length}`);
    }
    this.defaults = new Float32Array(this.channelCount);
    this.work = new Float32Array(this.channelCount);
    this.testValues = new Uint8Array(this.channelCount);
    this.testActive = new Uint8Array(this.channelCount);
    this.intensityMask = new Uint8Array(this.channelCount);
    this.output = output ?? new Uint8Array(this.channelCount);
    this.dirty = new Uint8Array(universeCount);
  }

  /** Force a raw channel to `value` (0-255), or release it with `null`. */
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

  /** Replace the intensity mask of one universe (`mask.length` must be 512). */
  setIntensityMask(universe: number, mask: ArrayLike<number>): void {
    if (!Number.isInteger(universe) || universe < 1 || universe > this.universeCount) {
      throw new RangeError(`universe ${universe} out of range 1..${this.universeCount}`);
    }
    if (mask.length !== CHANNELS_PER_UNIVERSE) {
      throw new RangeError(`intensity mask must have ${CHANNELS_PER_UNIVERSE} entries`);
    }
    const base = (universe - 1) * CHANNELS_PER_UNIVERSE;
    for (let i = 0; i < CHANNELS_PER_UNIVERSE; i++) {
      this.intensityMask[base + i] = mask[i] ? 1 : 0;
    }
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

/** Stage 1: start every frame from the profile defaults. */
export const defaultsStage: PipelineStage = {
  name: 'defaults',
  run(state) {
    state.work.set(state.defaults);
  },
};

/** Stage 2: per-channel forced values (backs `output.setChannelTest`). */
export const testLayerStage: PipelineStage = {
  name: 'testLayer',
  run(state) {
    if (state.testActiveCount === 0) return;
    const { work, testValues, testActive } = state;
    for (let i = 0; i < work.length; i++) {
      if (testActive[i] === 1) work[i] = testValues[i] as number;
    }
  },
};

/**
 * Stage 3: Grand Master and Blackout scale **only** channels marked in the intensity mask.
 * In M1 there is no patch, so the mask is empty and the test layer is raw: this stage is then
 * a no-op for test channels (by design). Masks arrive with the patch in M2/M3.
 */
export const mastersStage: PipelineStage = {
  name: 'masters',
  run(state) {
    const scale = state.blackout ? 0 : state.grandMaster;
    if (scale === 1) return;
    const { work, intensityMask } = state;
    for (let i = 0; i < work.length; i++) {
      if (intensityMask[i] === 1) work[i] = (work[i] as number) * scale;
    }
  },
};

/**
 * Stage 4: clamp, round to 8 bit and write into the output buffers, tracking which universes
 * actually changed. (16/24-bit encoding joins here when fixtures exist.)
 */
export const encodeStage: PipelineStage = {
  name: 'encode',
  run(state) {
    const { work, output, dirty } = state;
    dirty.fill(0);
    let dirtyCount = 0;
    for (let u = 0; u < state.universeCount; u++) {
      const base = u * CHANNELS_PER_UNIVERSE;
      let changed = false;
      for (let i = base; i < base + CHANNELS_PER_UNIVERSE; i++) {
        let v = work[i] as number;
        v = v < 0 ? 0 : v > 255 ? 255 : v;
        const byte = (v + 0.5) | 0;
        if (output[i] !== byte) {
          output[i] = byte;
          changed = true;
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

  constructor(universeCount: number, output?: Uint8Array) {
    this.state = new PipelineState(universeCount, output);
    this.stages = [defaultsStage, testLayerStage, mastersStage, encodeStage];
  }

  /** Insert a stage before the named one (e.g. cuelists before `masters`). */
  insertBefore(name: string, stage: PipelineStage): void {
    const at = this.stages.findIndex((s) => s.name === name);
    if (at < 0) throw new Error(`no pipeline stage named ${name}`);
    this.stages.splice(at, 0, stage);
  }

  /** Add a stage after every existing one (i.e. after `encode`; it may edit `output`). */
  append(stage: PipelineStage): void {
    this.stages.push(stage);
  }

  /** Run all stages in order. Allocation-free. */
  run(): void {
    const stages = this.stages;
    for (let i = 0; i < stages.length; i++) (stages[i] as PipelineStage).run(this.state);
  }
}
