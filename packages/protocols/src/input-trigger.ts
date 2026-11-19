/**
 * Threshold triggers on input channels (SPEC 8.2: "channel value thresholds -> commands").
 *
 * A trigger watches one channel value (0..255). It fires `up` when the value rises to `high` or
 * above and `down` when it falls to `low` or below; between the two nothing happens (hysteresis),
 * so a fader that wobbles around one threshold cannot chatter.
 */

export type ThresholdDirection = 'up' | 'down';

export interface ThresholdTriggerOptions {
  /** Level at or above which the trigger goes up. 1..255. */
  high: number;
  /** Level at or below which it goes down again (0..high-1). Default `max(0, high - hysteresis)`. */
  low?: number;
  /** Used when `low` is not given. Default 16. */
  hysteresis?: number;
  /**
   * State assumed before the first sample. `down` (default): a first sample at or above `high` fires
   * `up`. `up`: a first sample at or below `low` fires `down`. `silent`: the first sample only sets the state.
   */
  initial?: 'down' | 'up' | 'silent';
  onCross: (direction: ThresholdDirection, value: number) => void;
}

export class ThresholdTrigger {
  readonly high: number;
  readonly low: number;

  private state: 'down' | 'up' | 'unknown';
  /** The next sample only sets the state (no callback). */
  private silentNext: boolean;
  private readonly onCross: ThresholdTriggerOptions['onCross'];

  constructor(options: ThresholdTriggerOptions) {
    const hysteresis = options.hysteresis ?? 16;
    this.high = options.high;
    this.low = options.low ?? Math.max(0, options.high - hysteresis);
    if (!Number.isFinite(this.high) || this.high < 1 || this.high > 255) {
      throw new RangeError('high must be in 1..255');
    }
    if (!Number.isFinite(this.low) || this.low < 0 || this.low >= this.high) {
      throw new RangeError('low must be in 0..high-1');
    }
    const initial = options.initial ?? 'down';
    this.silentNext = initial === 'silent';
    this.state = initial === 'up' ? 'up' : initial === 'down' ? 'down' : 'unknown';
    this.onCross = options.onCross;
  }

  /** Current state (`unknown` only before the first sample of a `silent` trigger). */
  get level(): 'down' | 'up' | 'unknown' {
    return this.state;
  }

  /** Feed the channel's current value. Calls `onCross` at most once per call. */
  update(value: number): void {
    if (this.state === 'unknown') {
      this.state = value >= this.high ? 'up' : 'down';
      if (this.silentNext) {
        this.silentNext = false;
        return;
      }
    }
    if (this.state === 'down') {
      if (value >= this.high) {
        this.state = 'up';
        this.onCross('up', value);
      }
    } else if (value <= this.low) {
      this.state = 'down';
      this.onCross('down', value);
    }
  }

  /** Forget the state (e.g. when the source was lost): the next sample is treated as the first. */
  reset(initial: 'down' | 'up' | 'silent' = 'down'): void {
    this.silentNext = initial === 'silent';
    this.state = initial === 'up' ? 'up' : initial === 'down' ? 'down' : 'unknown';
  }
}

export interface ThresholdBinding extends Omit<ThresholdTriggerOptions, 'onCross'> {
  /** Beacon universe (1-based). */
  universe: number;
  /** Channel 1..512. */
  channel: number;
  onCross: (direction: ThresholdDirection, value: number, binding: ThresholdBinding) => void;
}

/**
 * A set of {@link ThresholdTrigger}s over universes. `feed(universe, data)` is cheap enough to call
 * for every received frame: only bound universes are scanned, nothing allocates.
 */
export class ThresholdTriggerSet {
  private readonly byUniverse = new Map<number, { channel: number; trigger: ThresholdTrigger }[]>();

  add(binding: ThresholdBinding): () => void {
    if (!Number.isInteger(binding.channel) || binding.channel < 1 || binding.channel > 512) {
      throw new RangeError('channel must be in 1..512');
    }
    const trigger = new ThresholdTrigger({
      ...binding,
      onCross: (direction, value) => {
        binding.onCross(direction, value, binding);
      },
    });
    const entry = { channel: binding.channel, trigger };
    const list = this.byUniverse.get(binding.universe) ?? [];
    list.push(entry);
    this.byUniverse.set(binding.universe, list);
    return () => {
      const current = this.byUniverse.get(binding.universe);
      if (!current) return;
      const at = current.indexOf(entry);
      if (at >= 0) current.splice(at, 1);
      if (current.length === 0) this.byUniverse.delete(binding.universe);
    };
  }

  /** Evaluate every trigger bound to `universe` against `data` (slot 1 is `data[0]`). */
  feed(universe: number, data: Uint8Array): void {
    const list = this.byUniverse.get(universe);
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const { channel, trigger } = list[i] as { channel: number; trigger: ThresholdTrigger };
      trigger.update(channel <= data.length ? (data[channel - 1] as number) : 0);
    }
  }

  /** Reset every trigger of a universe (call when its source was lost). */
  reset(universe: number, initial: 'down' | 'up' | 'silent' = 'down'): void {
    for (const { trigger } of this.byUniverse.get(universe) ?? []) trigger.reset(initial);
  }
}
