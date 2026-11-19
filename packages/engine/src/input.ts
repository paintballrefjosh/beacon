import type { PipelineState } from './pipeline.js';
import type { PlaybackEngine } from './playback.js';
import { CHANNELS_PER_UNIVERSE } from './shared.js';

/**
 * External input merge layer (SPEC 8.2): raw DMX from sACN, Art-Net or a USB widget joins
 * Beacon's output as a merge source, so an existing console can feed Beacon.
 *
 * Where it sits. The `input` stage runs after `encode` and before `testLayer`:
 *
 *   ... -> outputTransform -> encode -> input -> testLayer
 *
 * The feed is raw bytes, so it merges with Beacon's *encoded* output (cuelists, programmer and
 * parked values, masters, curves, all already applied), never with slot values. The Beacon-side
 * result stays in the private `base` buffer (`base` is only recomputed when something moves, so it
 * must never be modified in place); while any input is active the merged frame is built in a second
 * buffer and `testLayer` commits that one. The raw DMX test channels still win over everything.
 *
 * Masters. An external console has its own faders, so by default the Grand Master and Blackout do
 * **not** scale the feed. `applyMasters` changes that per layer or per source: `'intensity'` scales
 * (Grand Master x Blackout) the channels Beacon's patch knows as intensity, `'all'` scales every
 * channel the source covers (only sensible for a plain dimmer rig).
 *
 * Merge modes (per source; a source is one `(sourceId, universe)` pair):
 * - `htp`: per channel, the larger of Beacon's value and the input's.
 * - `ltp`: per channel, whichever changed most recently. Beacon's value changing (a fade, a GO)
 *   hands the channel back to Beacon, the console moving the fader takes it. A source's first
 *   frame counts as "changed" only for non-zero channels, so connecting a console that sits at
 *   zero does not black out Beacon.
 * - `priority`: compared with `beaconPriority` (default 100, like sACN): a higher source priority
 *   replaces Beacon on the channels the source covers, a lower one is ignored, equal falls back to HTP.
 * Several sources apply in ascending priority order (ties: oldest first), each against the result
 * of the previous ones. Channels past the end of a short frame (Art-Net may send fewer than 512
 * slots) are not touched.
 *
 * Loss. A source that sends nothing for `timeoutMs` is released: `snap` drops it at once, `fade`
 * fades it out over `fadeMs` (the merged result blends from the input back to Beacon's value).
 * Data arriving during the fade restores the source.
 *
 * Nothing in {@link InputLayer.run} allocates. `set`/`clear` run when the host's message arrives
 * (between frames); they allocate only the first time a `(source, universe)` pair is seen.
 */

export type InputMode = 'htp' | 'ltp' | 'priority';
export type InputRelease = 'snap' | 'fade';
export type InputMasters = 'none' | 'intensity' | 'all';

export interface InputOptions {
  mode: InputMode;
  /** 0..200 (sACN scale), compared with the layer's `beaconPriority` in `priority` mode. Default 100. */
  priority?: number;
  /** Silence after which the source is released, ms. Default: the layer's `timeoutMs`. */
  timeoutMs?: number;
  /** Default: the layer's `release`. */
  release?: InputRelease;
  /** Fade-out time for `release: 'fade'`, ms. Default: the layer's `fadeMs`. */
  fadeMs?: number;
  /** Default: the layer's `applyMasters`. */
  applyMasters?: InputMasters;
}

export interface InputLayerConfig {
  /** Default 5000 ms. */
  timeoutMs?: number;
  /** Default `snap`. */
  release?: InputRelease;
  /** Default 1000 ms. */
  fadeMs?: number;
  /** Default `none`: the feed is not scaled by Beacon's Grand Master / Blackout. */
  applyMasters?: InputMasters;
  /** Beacon's own merge priority for `priority` mode. Default 100. */
  beaconPriority?: number;
  /** Most `(source, universe)` pairs held at once. Default 256. */
  maxSources?: number;
}

export type ResolvedInputConfig = Required<InputLayerConfig>;

export const DEFAULT_INPUT_CONFIG: ResolvedInputConfig = {
  timeoutMs: 5000,
  release: 'snap',
  fadeMs: 1000,
  applyMasters: 'none',
  beaconPriority: 100,
  maxSources: 256,
};

/** Default priority of a source (sACN's default). */
export const DEFAULT_INPUT_PRIORITY = 100;
export const MAX_INPUT_PRIORITY = 200;

const MODES: readonly string[] = ['htp', 'ltp', 'priority'];
const RELEASES: readonly string[] = ['snap', 'fade'];
const MASTERS: readonly string[] = ['none', 'intensity', 'all'];

/** Validate layer settings and fill in defaults. Throws `RangeError` / `TypeError`. */
export function resolveInputConfig(config: InputLayerConfig = {}): ResolvedInputConfig {
  const out = { ...DEFAULT_INPUT_CONFIG, ...stripUndefined(config) };
  if (!(out.timeoutMs > 0)) throw new RangeError('input.timeoutMs must be > 0');
  if (!RELEASES.includes(out.release)) throw new TypeError('input.release must be snap or fade');
  if (!(out.fadeMs >= 0)) throw new RangeError('input.fadeMs must be >= 0');
  if (!MASTERS.includes(out.applyMasters)) {
    throw new TypeError('input.applyMasters must be none, intensity or all');
  }
  assertPriority(out.beaconPriority, 'input.beaconPriority');
  if (!Number.isInteger(out.maxSources) || out.maxSources < 1) {
    throw new RangeError('input.maxSources must be a positive integer');
  }
  return out;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  const out: Partial<T> = {};
  for (const key of Object.keys(value) as (keyof T)[]) {
    if (value[key] !== undefined) out[key] = value[key];
  }
  return out;
}

function assertPriority(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_INPUT_PRIORITY) {
    throw new RangeError(`${what} must be an integer in 0..${MAX_INPUT_PRIORITY}`);
  }
}

/** Validate per-source options. Throws `RangeError` / `TypeError`. */
export function assertInputOptions(opts: InputOptions): void {
  if (!MODES.includes(opts.mode)) throw new TypeError('mode must be htp, ltp or priority');
  if (opts.priority !== undefined) assertPriority(opts.priority, 'priority');
  if (opts.timeoutMs !== undefined && !(opts.timeoutMs > 0)) {
    throw new RangeError('timeoutMs must be > 0');
  }
  if (opts.release !== undefined && !RELEASES.includes(opts.release)) {
    throw new TypeError('release must be snap or fade');
  }
  if (opts.fadeMs !== undefined && !(opts.fadeMs >= 0)) throw new RangeError('fadeMs must be >= 0');
  if (opts.applyMasters !== undefined && !MASTERS.includes(opts.applyMasters)) {
    throw new TypeError('applyMasters must be none, intensity or all');
  }
}

/** Reported to the host when a source appears or is released by timeout. */
export interface InputEvent {
  kind: 'active' | 'lost';
  sourceId: string;
  universe: number;
}

const HTP = 0;
const LTP = 1;
const PRIORITY = 2;
const RULE_HTP = 0;
const RULE_REPLACE = 1;
const RULE_IGNORE = 2;
const M_NONE = 0;
const M_INTENSITY = 1;
const M_ALL = 2;

class InputEntry {
  readonly data = new Uint8Array(CHANNELS_PER_UNIVERSE);
  length = 0;
  offset = 0;
  mode = HTP;
  priority = DEFAULT_INPUT_PRIORITY;
  timeoutMs = 0;
  fade = false;
  fadeMs = 0;
  masters = M_NONE;
  /** Applied at the next frame: `lastUpdate = timeMs`. */
  touched = false;
  lastUpdate = 0;
  /** 0 = live, 1 = fading out. */
  fading = false;
  fadeStart = 0;
  /** LTP: last seen input values and the frame each channel last changed in (0 = never). */
  prev: Uint8Array | null = null;
  stamp: Uint32Array | null = null;
  sourceId = '';
  universe = 0;
}

/** Beacon-side change tracking of a universe that has LTP sources. */
interface LtpTracker {
  prev: Uint8Array;
  stamp: Uint32Array;
  /** Frame it was last updated for. */
  frame: number;
}

export class InputLayer {
  /** Number of active (or fading) sources. */
  get activeCount(): number {
    return this.entries.length;
  }

  /** Called when a source appears (first data) or is released by timeout. May allocate. */
  onEvent: ((event: InputEvent) => void) | null = null;

  readonly config: ResolvedInputConfig;

  private readonly universeCount: number;
  private readonly playback: PlaybackEngine;
  private entries: InputEntry[] = [];
  private readonly pool: InputEntry[] = [];
  private merged: Uint8Array | null = null;
  private readonly trackers: (LtpTracker | null)[];
  private intensityMask: Uint8Array | null = null;
  private maskRevision = -1;
  private frame = 0;

  constructor(universeCount: number, playback: PlaybackEngine, config: InputLayerConfig = {}) {
    this.universeCount = universeCount;
    this.playback = playback;
    this.config = resolveInputConfig(config);
    this.trackers = new Array<LtpTracker | null>(universeCount).fill(null);
  }

  /**
   * Store the latest data of a source. `data` is copied (1..512 slots). Takes effect at the next
   * frame and (re)starts the source's timeout.
   */
  set(sourceId: string, universe: number, data: ArrayLike<number>, opts: InputOptions): void {
    if (!Number.isInteger(universe) || universe < 1 || universe > this.universeCount) {
      throw new RangeError(`universe ${universe} out of range 1..${this.universeCount}`);
    }
    const length = Math.min(CHANNELS_PER_UNIVERSE, data.length);
    if (length < 1) throw new RangeError('input data must hold at least one slot');
    assertInputOptions(opts);

    let entry = this.find(sourceId, universe);
    const isNew = entry === null;
    if (entry === null) {
      if (this.entries.length >= this.config.maxSources) {
        throw new RangeError(`too many input sources (max ${this.config.maxSources})`);
      }
      entry = this.pool.pop() ?? new InputEntry();
      entry.sourceId = sourceId;
      entry.universe = universe;
      entry.offset = (universe - 1) * CHANNELS_PER_UNIVERSE;
      entry.length = 0;
      entry.fading = false;
      entry.data.fill(0);
      entry.prev?.fill(0);
      entry.stamp?.fill(0);
    }
    const c = this.config;
    entry.mode = opts.mode === 'ltp' ? LTP : opts.mode === 'priority' ? PRIORITY : HTP;
    entry.priority = opts.priority ?? DEFAULT_INPUT_PRIORITY;
    entry.timeoutMs = opts.timeoutMs ?? c.timeoutMs;
    entry.fade = (opts.release ?? c.release) === 'fade';
    entry.fadeMs = opts.fadeMs ?? c.fadeMs;
    const masters = opts.applyMasters ?? c.applyMasters;
    entry.masters = masters === 'all' ? M_ALL : masters === 'intensity' ? M_INTENSITY : M_NONE;
    entry.fading = false;
    entry.touched = true;

    const nextFrame = this.frame + 1;
    if (entry.mode === LTP) {
      this.ensureLtp(entry, universe);
      const prev = entry.prev as Uint8Array;
      const stamp = entry.stamp as Uint32Array;
      for (let i = 0; i < length; i++) {
        const v = data[i] as number;
        if (v !== prev[i]) {
          prev[i] = v;
          stamp[i] = nextFrame;
        }
      }
    }
    for (let i = 0; i < length; i++) entry.data[i] = data[i] as number;
    entry.length = length;

    if (isNew) {
      this.insert(entry);
      this.onEvent?.({ kind: 'active', sourceId, universe });
    } else {
      this.resort();
    }
  }

  /** Remove a source's data on one universe, or on all of them when `universe` is omitted. */
  clear(sourceId: string, universe?: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i] as InputEntry;
      if (e.sourceId === sourceId && (universe === undefined || e.universe === universe)) {
        this.remove(i);
      }
    }
  }

  clearAll(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) this.remove(i);
  }

  /** The current data of a source (live view, `length` slots valid), or null. */
  read(sourceId: string, universe: number): { data: Uint8Array; length: number } | null {
    const entry = this.find(sourceId, universe);
    return entry ? { data: entry.data, length: entry.length } : null;
  }

  /** Number of pooled (released) entries; for tests. */
  get pooledCount(): number {
    return this.pool.length;
  }

  /**
   * The `input` pipeline stage. Builds the merged frame when any source is active and points
   * `state.frameSource` at it; otherwise `frameSource` is `base`. Allocation free.
   */
  run(state: PipelineState): void {
    const frame = ++this.frame;
    const entries = this.entries;
    if (entries.length === 0) {
      state.frameSource = state.base;
      return;
    }
    const now = state.timeMs;

    // Timeouts and releases first, so a lost source does not count this frame.
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i] as InputEntry;
      if (e.touched) {
        e.touched = false;
        e.lastUpdate = now;
        e.fading = false;
      } else if (e.fading) {
        if (now - e.fadeStart >= e.fadeMs) this.remove(i);
      } else if (now - e.lastUpdate >= e.timeoutMs) {
        this.onEvent?.({ kind: 'lost', sourceId: e.sourceId, universe: e.universe });
        if (e.fade && e.fadeMs > 0) {
          e.fading = true;
          e.fadeStart = now;
        } else {
          this.remove(i);
        }
      }
    }
    if (entries.length === 0) {
      state.frameSource = state.base;
      return;
    }

    const base = state.base;
    const merged = (this.merged ??= new Uint8Array(base.length));
    merged.set(base);

    // Beacon-side change tracking for LTP universes (once per universe per frame).
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] as InputEntry;
      if (e.mode === LTP) this.trackBeacon(e.universe, base, frame);
    }

    const scale = state.masterScale;
    const beaconPriority = this.config.beaconPriority;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] as InputEntry;
      const scaled = e.masters !== M_NONE && scale < 1;
      const mask = scaled && e.masters === M_INTENSITY ? this.currentMask() : null;
      const level = e.fading ? Math.max(0, 1 - (now - e.fadeStart) / e.fadeMs) : 1;
      const { data, offset, length, priority } = e;
      const tracker = e.mode === LTP ? (this.trackers[e.universe - 1] ?? null) : null;
      const stamp = e.stamp;
      let rule = RULE_HTP;
      if (e.mode === PRIORITY) {
        rule =
          priority > beaconPriority
            ? RULE_REPLACE
            : priority < beaconPriority
              ? RULE_IGNORE
              : RULE_HTP;
      }
      for (let ch = 0; ch < length; ch++) {
        let v = data[ch] as number;
        if (scaled && (mask === null || mask[offset + ch] === 1)) v = (v * scale + 0.5) | 0;
        const b = merged[offset + ch] as number;
        let m: number;
        if (e.mode === LTP) {
          const s = (stamp as Uint32Array)[ch] as number;
          m = s !== 0 && s >= ((tracker as LtpTracker).stamp[offset + ch] as number) ? v : b;
        } else if (rule === RULE_REPLACE) {
          m = v;
        } else if (rule === RULE_IGNORE) {
          m = b;
        } else {
          m = v > b ? v : b;
        }
        if (level < 1) m = (b + (m - b) * level + 0.5) | 0;
        merged[offset + ch] = m;
      }
    }
    state.frameSource = merged;
  }

  // ------------------------------------------------------------------ internals

  private find(sourceId: string, universe: number): InputEntry | null {
    const entries = this.entries;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i] as InputEntry;
      if (e.universe === universe && e.sourceId === sourceId) return e;
    }
    return null;
  }

  /** Insert after every entry with a priority <= its own (ascending, stable). */
  private insert(entry: InputEntry): void {
    const entries = this.entries;
    let at = entries.length;
    while (at > 0 && (entries[at - 1] as InputEntry).priority > entry.priority) at--;
    entries.splice(at, 0, entry);
  }

  /** Restore the ascending priority order after a priority change (insertion sort, no allocation). */
  private resort(): void {
    const entries = this.entries;
    for (let i = 1; i < entries.length; i++) {
      const e = entries[i] as InputEntry;
      let j = i - 1;
      while (j >= 0 && (entries[j] as InputEntry).priority > e.priority) {
        entries[j + 1] = entries[j] as InputEntry;
        j--;
      }
      entries[j + 1] = e;
    }
  }

  private remove(index: number): void {
    const entries = this.entries;
    const entry = entries[index] as InputEntry;
    for (let j = index; j < entries.length - 1; j++) entries[j] = entries[j + 1] as InputEntry;
    entries.length--;
    this.pool.push(entry);
  }

  private ensureLtp(entry: InputEntry, universe: number): void {
    entry.prev ??= new Uint8Array(CHANNELS_PER_UNIVERSE);
    entry.stamp ??= new Uint32Array(CHANNELS_PER_UNIVERSE);
    if (this.trackers[universe - 1] === null) {
      // Called between frames: `base` is Beacon's untouched last frame. A tracker starts from it
      // with "never changed", so only later Beacon changes take a channel back.
      this.trackers[universe - 1] = {
        prev: new Uint8Array(CHANNELS_PER_UNIVERSE),
        stamp: new Uint32Array(CHANNELS_PER_UNIVERSE),
        frame: -1,
      };
    }
  }

  private trackBeacon(universe: number, base: Uint8Array, frame: number): void {
    const tracker = this.trackers[universe - 1] as LtpTracker;
    if (tracker.frame === frame) return;
    const first = tracker.frame === -1;
    tracker.frame = frame;
    const offset = (universe - 1) * CHANNELS_PER_UNIVERSE;
    const { prev, stamp } = tracker;
    for (let i = 0; i < CHANNELS_PER_UNIVERSE; i++) {
      const v = base[offset + i] as number;
      if (v !== prev[i]) {
        prev[i] = v;
        // The very first sighting is the baseline, not a change.
        if (!first) stamp[i] = frame;
      }
    }
  }

  /** Intensity mask for the loaded program, rebuilt when a new program was installed. */
  private currentMask(): Uint8Array {
    const pb = this.playback;
    if (this.intensityMask === null) {
      this.intensityMask = new Uint8Array(this.universeCount * CHANNELS_PER_UNIVERSE);
      this.maskRevision = -1;
    }
    if (this.maskRevision !== pb.programRevision) {
      pb.fillIntensityMask(this.intensityMask);
      this.maskRevision = pb.programRevision;
    }
    return this.intensityMask;
  }
}
