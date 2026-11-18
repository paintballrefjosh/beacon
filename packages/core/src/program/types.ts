import type { AttributeCategory } from '../attributes.js';

/**
 * The compiled playback program: the contract between the show compiler (main thread,
 * `compileProgram`) and the engine worker (SPEC §5.5).
 *
 * Everything is resolved to **slots**. A slot is one logical attribute channel of one fixture
 * (one cell of it, for multi-cell fixtures): e.g. "fixture 101 Dimmer" or "fixture 201
 * ColorAdd_R cell 3". Values are normalized 0..1 floats. The compiler has already resolved
 * blocked/tracking cue state, preset references, groups and colour intents, so the engine only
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
   * (universe 0) and every colour emitter slot of the fixture points at it.
   */
  scaledBy: number;
}

/** Fade/delay seconds per category for one cue, intensity split into up/down. */
export interface ProgramTiming {
  /** Intensity going up (and all non-intensity categories unless overridden). */
  fadeInSec: number;
  delayInSec: number;
  /** Intensity going down. */
  fadeOutSec: number;
  delayOutSec: number;
  /** Overrides for non-intensity categories; absent = use fade-in/delay-in. */
  byCategory: Partial<Record<AttributeCategory, { fadeSec: number; delaySec: number }>>;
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
}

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
  /** Initial master level; runtime level is set by `setCuelistMaster`. */
  masterLevel: number;
  cues: ProgramCue[];
}

/** Engine-wide playback settings (from show/system settings). */
export interface ProgramSettings {
  /** Back uses this time when set; otherwise the target cue's own timing. */
  backTimeSec: number | null;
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
}
