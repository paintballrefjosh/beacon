import type { AttributeCategory } from '../attributes.js';

/**
 * The compiled playback program: the contract between the show compiler (main thread,
 * `compileProgram`) and the engine worker (SPEC §5.5).
 *
 * Everything is resolved to **slots**. A slot is one logical attribute channel of one fixture
 * (one cell of it, for multi-cell fixtures): e.g. "fixture 101 Dimmer" or "fixture 201
 * ColorAdd_R cell 3". Values are normalized 0..1 floats. The compiler has already resolved
 * blocked/tracking cue state, preset references, groups and color intents, so the engine only
 * fades numbers between looks and encodes them.
 *
 * Every type here is structured-cloneable (it crosses `postMessage`). Typed arrays are used
 * where the engine reads per frame.
 */

/** Dimmer curve applied at output (intensity slots only). */
export const DIMMER_CURVE_IDS = { linear: 0, square: 1, 's-curve': 2, custom: 0 } as const;
export type DimmerCurveId = 0 | 1 | 2;

export interface ProgramSlot {
  /** Stable key used to carry runtime state across program reloads: `${fixtureId}/${attrKey}`. */
  key: string;
  fixtureId: string;
  /** Attribute key, e.g. `Dimmer` or `ColorAdd_R.3` (see `formatAttributeKey`). */
  attribute: string;
  category: AttributeCategory;
  /** 1-based universe and DMX address of the coarse byte; `0` for virtual slots (no output). */
  universe: number;
  address: number;
  /** 8, 16 or 24 (bytes = resolution / 8, coarse first). Ignored for virtual slots. */
  resolution: 8 | 16 | 24;
  /** Profile default (normalized). Value when no layer contributes. */
  default: number;
  /** Intensity: scaled by cuelist masters, Grand Master and Blackout; merges HTP by default. */
  intensity: boolean;
  /** Discrete value (capability / wheel slot / gobo): never crossfaded; snaps (SPEC §5.3). */
  snap: boolean;
  /** Invert at output (pan/tilt invert from the fixture). */
  invert: boolean;
  /**
   * Normalized offset added at output (pan/tilt offset from the fixture, `0` for every other
   * slot). Output order: `value + offset` -> clamp to 0..1 -> `invert` -> `curve` -> encode, so
   * the offset is in the attribute's own direction and an inverted axis is inverted last.
   */
  offset: number;
  /** Dimmer curve at output (intensity slots only). */
  curve: DimmerCurveId;
  /**
   * Virtual dimmer (SPEC §4.2): index of the virtual intensity slot that scales this emitter
   * slot after the merge, or -1. Fixtures without a real `Dimmer` get one virtual slot
   * (universe 0) and every color emitter slot of the fixture points at it.
   */
  scaledBy: number;
}

/** How a cue fades: one time for every parameter (rising and falling intensity, all LTP). */
export interface ProgramTiming {
  fadeSec: number;
  curve: 'linear' | 'ease' | 'snap';
}

export type ProgramTrigger =
  | { kind: 'go' }
  /** Fire `waitSec` after the previous cue completes (all fades and delays done). */
  | { kind: 'follow'; waitSec: number }
  /** Fire `waitSec` after the previous cue starts. */
  | { kind: 'wait'; waitSec: number };

/** A fully resolved cue look. */
export interface ProgramCue {
  id: string;
  /** Display number ("1", "1.5"). Cues are in ascending number order in `ProgramCuelist.cues`. */
  number: string;
  name: string;
  /** Slot indexes this cue sets (ascending, unique). */
  slots: Int32Array;
  /** Target normalized value per entry in `slots`. */
  values: Float32Array;
  timing: ProgramTiming;
  /**
   * Trigger of THIS cue: how it fires relative to the previous cue. `follow`/`wait` on cue N
   * mean "after cue N-1 completes/starts, automatically GO into cue N".
   */
  trigger: ProgramTrigger;
  /** After this cue completes, jump to `cueIndex` instead of the next cue (`loopCount` times, then continue). */
  link: { cueIndex: number; loopCount: number | null } | null;
  /** Move-in-black allowed for this cue's non-intensity values (SPEC §5.3). */
  markEnabled: boolean;
  /** Firing this cue restarts its effects (SPEC §6). Absent = false. */
  restartEffects?: boolean;
  /** Effects that run while this cue is the cuelist's active cue (SPEC §6). */
  effects: ProgramEffect[];
}

/** What Back does on the first cue of a cuelist (SPEC §5.3). */
export type BackFromFirst = 'stay' | 'release' | 'last';

export interface ProgramCuelist {
  id: string;
  number: number;
  name: string;
  priority: number;
  intensityMerge: 'HTP' | 'LTP';
  /** Slots the cuelist touched before but the new cue doesn't set: release them or hold them. */
  unrecordedFixtures: 'release' | 'hold';
  releaseTimeSec: number;
  wrap: boolean;
  /**
   * What Back does on the first cue (already resolved against the general default): `stay` keeps
   * the cue (a wrapping list goes to its last cue), `release` releases the cuelist, `last` goes
   * to the last cue.
   */
  backFromFirst: BackFromFirst;
  /** Initial master level; runtime level is set by `setCuelistMaster`. */
  masterLevel: number;
  /** GO runs by itself each time a show has opened. */
  autoPlay: boolean;
  /** Where effects count from (SPEC §6). Absent = `tempo`. */
  effectSync?: 'cuelist' | 'tempo';
  cues: ProgramCue[];
}

/** Engine-wide playback settings (from show/system settings). */
export interface ProgramSettings {
  /** Back uses this time when set; otherwise the target cue's own timing. */
  backTimeSec: number | null;
  /** The general default of what Back does on a cuelist's first cue. */
  backFromFirst: BackFromFirst;
  /** Where discrete values snap: at end of delay (0) or at this fraction of the fade (e.g. 0.5). */
  snapAt: 0 | 0.5;
}

export interface PlaybackProgram {
  /** Monotonic; echoed in playback state so clients can tell which program is running. */
  version: number;
  slots: ProgramSlot[];
  cuelists: ProgramCuelist[];
  settings: ProgramSettings;
}

// ---------------------------------------------------------------------------
// Effects (SPEC §6, M6)
// ---------------------------------------------------------------------------

/** Waveform generator ids (index into `WAVEFORMS` in schemas/effect.ts). */
export type ProgramWaveformId = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * A compiled effect. The compiler has resolved targets (groups/fixtures), attributes, color
 * intents and position presets to slots, and has baked every per-slot phase (start + spread +
 * blocks/wings/direction + spatial position) into `phases`. The engine (and the web preview,
 * through the shared evaluator) only needs time/tempo to produce values.
 *
 * Value semantics (normalized 0..1, before masters): for `mode: 'relative'` the effect adds
 * `offset + size * (g - 0.5)` to the underlying layer value (g = generator output 0..1);
 * for `'absolute'` it replaces it with `offset + size * g`. Results are clamped to 0..1.
 * Chase effects are always absolute (they select step values).
 */
export interface ProgramEffect {
  /** Effect instance id (stable across reloads; carries runtime phase/fade state). */
  id: string;
  kind: 'waveform' | 'shape' | 'chase';
  /** `waveform` kind: generator id. `shape` kind: ignored. */
  waveform: ProgramWaveformId;
  /** `shape` kind: 0 circle, 1 figure8, 2 panWave, 3 tiltWave, 4 square. */
  shape: 0 | 1 | 2 | 3 | 4;
  /** Cycles per second, or cycles per beat × the global tempo. */
  rate: { mode: 'hz'; hz: number } | { mode: 'tempo'; multiplier: number };
  size: number;
  offset: number;
  mode: 'relative' | 'absolute';
  /** Fraction of the cycle that is "on" for square/step waveforms and chase steps (0..1). */
  duty: number;
  fadeInSec: number;
  fadeOutSec: number;
  /** Target slots (one entry per driven slot). */
  slots: Int32Array;
  /** Phase offset per entry in `slots`, in cycles (0..1). */
  phases: Float32Array;
  /**
   * Overlap (the fixtures take turns): the part of the cycle (0..1) an entry's turn lasts, from
   * the start of its own cycle. The entry goes through the whole wave in its turn and waits for
   * the rest. Given together with `waitLow`, or neither: then every entry always runs.
   */
  window?: number;
  /**
   * With `window`, per entry: 1 = waits at the low end of its swing (intensity), 0 = waits at the
   * underlying value, 2 = the same, and eases into and out of its turn (pan and tilt).
   */
  waitLow?: Uint8Array;
  /**
   * Per-entry role for `shape` effects: 1 = pan, 2 = tilt (shapes drive pan/tilt pairs with
   * cos/sin); 0 for everything else.
   */
  roles: Uint8Array;
  /** `chase` kind: number of steps (colors) per cycle; 0 otherwise. */
  steps: number;
  /**
   * `chase` kind: absolute value per (entry, step), row-major `values[entry * steps + step]`
   * (each color already resolved per fixture by the color engine). Empty otherwise.
   */
  stepValues: Float32Array;
  /** `chase` kind: crossfade fraction between steps (0 = snap, 1 = full fade). */
  stepFade: number;
}

/** A sparse slot→value set (programmer, parked values, preview overlays). */
export interface SlotValues {
  slots: Int32Array;
  values: Float32Array;
}

/** Runtime state of one cuelist, as reported by the engine (≤ 10 Hz and on every transition). */
export interface CuelistRuntimeState {
  cuelistId: string;
  /** Index into `ProgramCuelist.cues` of the current cue, or -1 when released/idle. */
  activeCueIndex: number;
  activeCueId: string | null;
  /** Index of the cue the next GO will fire, or -1 (end of list without wrap). */
  nextCueIndex: number;
  /** 0..1 progress of the running transition, 1 when complete. */
  progress: number;
  /** Seconds until an automatic follow/wait fires, or null. */
  pendingTriggerSec: number | null;
  master: number;
  /** Fading out after release. */
  releasing: boolean;
  /** Fades and follow/wait timers are frozen (Pause). */
  paused: boolean;
  /**
   * The cue that is visually fading out, or -1: the cue a Back just left, or the cue being
   * released. The GUI recedes its fill from `leavingFrom` to 0 over `progress`.
   */
  leavingCueIndex: number;
  leavingCueId: string | null;
  /** How full (0..1) the leaving cue's fill was when it started to leave. */
  leavingFrom: number;
}
