import type { PipelineStage, PipelineState } from './pipeline.js';
import { CHANNELS_PER_UNIVERSE } from './shared.js';

/**
 * Synthetic per-frame workload for benchmarking (SPEC §5.6). **Not for production use**: it
 * overwrites output channels with generated data. It is off unless `EngineConfig.syntheticLoad`
 * is set.
 *
 * It approximates the worst case of later milestones (M3 fades and M6 effects touching every
 * channel on every frame). For every channel of every fixture in every universe, each frame:
 *
 * 1. crossfades between two preallocated Float32 states (`from` and `to`, 0..255) using a
 *    cubic ease-in-out curve whose progress is a triangle wave with a per-fixture phase offset
 *    (plus a small per-channel stagger);
 * 2. adds a sine effect with the same phase (one `Math.sin` per channel);
 * 3. encodes the result as a 16-bit value (0..65535) and writes one byte of it (even channel
 *    index within a fixture = high byte, odd = low byte of its own value).
 *
 * The stage runs after `encode`, writes straight into the universe buffers and updates the
 * dirty flags. It allocates nothing per frame: all state is created in the constructor.
 */
export interface SyntheticLoadConfig {
  /** Fixtures per universe (>= 1). */
  fixturesPerUniverse: number;
  /** Channels per fixture (>= 1). `fixturesPerUniverse * channelsPerFixture` must be <= 512. */
  channelsPerFixture: number;
}

/** Validate a {@link SyntheticLoadConfig}; throws `RangeError` / `TypeError`. */
export function assertSyntheticLoadConfig(config: SyntheticLoadConfig): void {
  if (typeof config !== 'object') throw new TypeError('syntheticLoad must be an object');
  const { fixturesPerUniverse: f, channelsPerFixture: c } = config;
  if (!Number.isInteger(f) || f < 1) {
    throw new RangeError('syntheticLoad.fixturesPerUniverse must be an integer >= 1');
  }
  if (!Number.isInteger(c) || c < 1) {
    throw new RangeError('syntheticLoad.channelsPerFixture must be an integer >= 1');
  }
  if (f * c > CHANNELS_PER_UNIVERSE) {
    throw new RangeError(
      `syntheticLoad uses ${f * c} channels per universe; the limit is ${CHANNELS_PER_UNIVERSE}`,
    );
  }
}

const TAU = Math.PI * 2;
/** Fade cycle length in seconds (there and back). */
const FADE_PERIOD_S = 4;
/** Effect frequency in Hz and amplitude in 8-bit units. */
const EFFECT_HZ = 1.5;
const EFFECT_AMPLITUDE = 24;
/** Phase step between neighbouring channels of a fixture, in cycles. */
const CHANNEL_STAGGER = 0.03125;

export class SyntheticLoadStage implements PipelineStage {
  readonly name = 'syntheticLoad';

  private readonly universeCount: number;
  private readonly fixtures: number;
  private readonly channels: number;
  private readonly framePeriodS: number;
  /** Crossfade source and target, per channel of the whole rig (0..255). */
  private readonly from: Float32Array;
  private readonly to: Float32Array;
  /** Per-fixture phase offsets in cycles (0..1). */
  private readonly phase: Float32Array;
  private frame = 0;

  constructor(universeCount: number, frameRateHz: number, config: SyntheticLoadConfig) {
    assertSyntheticLoadConfig(config);
    this.universeCount = universeCount;
    this.fixtures = config.fixturesPerUniverse;
    this.channels = config.channelsPerFixture;
    this.framePeriodS = 1 / frameRateHz;
    const total = universeCount * CHANNELS_PER_UNIVERSE;
    this.from = new Float32Array(total);
    this.to = new Float32Array(total);
    this.phase = new Float32Array(this.fixtures * universeCount);
    // Deterministic pseudo-random states (xorshift32), so runs are comparable.
    let x = 0x9e3779b9;
    const next = (): number => {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      return x / 0x100000000;
    };
    for (let i = 0; i < total; i++) {
      this.from[i] = next() * 255;
      this.to[i] = next() * 255;
    }
    for (let i = 0; i < this.phase.length; i++) this.phase[i] = next();
  }

  run(state: PipelineState): void {
    const { universeCount, fixtures, channels, from, to, phase, framePeriodS } = this;
    const { output, dirty } = state;
    const time = this.frame++ * framePeriodS;
    const fadeBase = time / FADE_PERIOD_S;
    const fxBase = time * EFFECT_HZ;
    let dirtyCount = state.dirtyCount;

    for (let u = 0; u < universeCount; u++) {
      const universeBase = u * CHANNELS_PER_UNIVERSE;
      let changed = false;
      for (let f = 0; f < fixtures; f++) {
        const offset = phase[u * fixtures + f] as number;
        const fixtureBase = universeBase + f * channels;
        for (let c = 0; c < channels; c++) {
          const i = fixtureBase + c;
          // Per-channel phase: fixture offset plus a small stagger across its channels.
          const stagger = offset + c * CHANNEL_STAGGER;
          // Triangle wave 0..1..0, then cubic ease-in-out.
          const cycle = fadeBase + stagger;
          let p = cycle - Math.floor(cycle);
          p = p < 0.5 ? p * 2 : 2 - p * 2;
          const q = 2 - 2 * p;
          const eased = p < 0.5 ? 4 * p * p * p : 1 - (q * q * q) / 2;
          const a = from[i] as number;
          let v =
            a +
            ((to[i] as number) - a) * eased +
            Math.sin(TAU * (fxBase + stagger)) * EFFECT_AMPLITUDE;
          v = v < 0 ? 0 : v > 255 ? 255 : v;
          const v16 = (v * 257 + 0.5) | 0;
          const byte = c & 1 ? v16 & 0xff : v16 >> 8;
          if (output[i] !== byte) {
            output[i] = byte;
            changed = true;
          }
        }
      }
      if (changed && dirty[u] === 0) {
        dirty[u] = 1;
        dirtyCount++;
      }
    }
    state.dirtyCount = dirtyCount;
  }
}
