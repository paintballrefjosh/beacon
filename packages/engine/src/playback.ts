import { applyEffectArgs } from '@beacon/core/fx-eval';
import type {
  ActorSummary,
  CuelistRuntimeState,
  PlaybackProgram,
  ProgramCuelist,
  ProgramEffect,
  ProgramTiming,
  SlotValues,
} from '@beacon/core';
import { FxSet, remapEffect, validateEffect } from './effects.js';

/**
 * Argument block of the per-frame effect evaluation (`applyEffectArgs`): elapsed cycles and fade
 * level. Passing them in a typed array instead of as call arguments keeps the frame loop free of
 * boxed-number garbage (see `applyEffectArgs`). The cycles are `effectCycles(def, (t - startMs) /
 * 1000, beats)`, written out at the call sites for the same reason.
 */
const fxArgs = new Float64Array(2);
import { CHANNELS_PER_UNIVERSE } from './shared.js';
import { TempoClock } from './tempo.js';
import type { CueEvent } from './types.js';

/**
 * The playback engine: cuelists, programmer, parked values, masters and the output transform,
 * all over **slots** (SPEC §5.1, §5.3, §5.5). It runs inside the engine worker; it has no
 * dependency on `worker_threads`, so it is unit-testable with a virtual clock.
 *
 * ## Time
 *
 * Nothing in here reads a clock. Commands are queued and applied at the start of the next
 * frame, with that frame's time (`timeMs`, the scheduler's frame time); fades, delays and
 * triggers are computed from it. A GO therefore always starts exactly on a frame boundary
 * (first changed DMX frame = the next frame), and tests drive frames with any virtual clock.
 *
 * ## Frame (stage order = SPEC §5.1)
 *
 *   defaults -> cuelists -> programmer -> parked -> masters -> virtual dimmer -> output transform
 *   (offset, clamp, invert, curve) -> encode (to `base`); the pipeline's `testLayer` stage then overlays raw DMX test values.
 *
 * Everything the frame touches is preallocated at `load()` (slot count changes reallocate; a
 * frame allocates nothing). When nothing is moving and nothing changed, the frame is skipped
 * entirely (`computeFrame` false): the previous result is still in `base`/`published`.
 *
 * ## Cuelist state
 *
 * Each cuelist keeps per-slot state in "local" space (the union of the slots its cues
 * reference): `from`, `to` and a transition **group** id. Slots that share timing (same
 * category / intensity direction / discrete flag) share one group, which stores `t0`, `t1` and
 * the curve once; each frame computes one progress value per group (a handful) and a slot is
 * just `from + (to - from) * progress[group]`. Group 0 means "settled at `value`". Step groups
 * (discrete attributes, `snap` curve, release of non-intensity) hold `from` and jump to `to`
 * at `t1`. `dropAtEnd` slots stop being claimed by the cuelist once their group finishes.
 * Starting a cue rebases every claimed slot onto fresh groups (`from` = its current value). Group
 * ids are static per timing key, so a cue that sets every slot of its cuelist can be rebased with
 * array copies and range fills (`fireFast`), see there.
 *
 * Programs are prepared (`prepareProgram`: tables, arrays, per-cue lookups) when they arrive and
 * only swapped in at the start of a frame (`applyProgram`).
 */

/**
 * The merged slot values before the masters (see `PlaybackEngine.requestPreMaster`): a fresh
 * copy, indexed like `PlaybackProgram.slots` of `programVersion`.
 */
export interface PreMasterValues {
  values: Float32Array;
  programVersion: number;
}

/** Slot values reported to listeners are only recomputed this often while animating. */
export const REPORT_INTERVAL_MS = 100;

const NO_PRIORITY = -2147483648;
/** Transition groups per cuelist (slots that share timing share a group). Ids fit an Int8. */
const MAX_GROUPS = 64;
/**
 * Group ids are static per timing key (`key = selector * 2 + discrete`, 14 keys): the groups of a
 * cue's own transition are `GROUP_MAIN + key`, those of a mark (move-in-black preset) are
 * `GROUP_MARK + key`, and release/unrecorded-slot groups are allocated from `GROUP_DYNAMIC` up.
 * Static ids let a cue fire write whole ranges of slots at once (see `fireFast`).
 */
const GROUP_MAIN = 1;
const GROUP_MARK = 15;
const GROUP_DYNAMIC = 29;
/** Non-intensity timing keys (`selector 2..6`) are 4..13; `keyStart` has a boundary per key. */
const KEY_FIRST = 4;
const KEY_END = 14;
const KIND_LINEAR = 0;
const KIND_EASE = 1;
const KIND_STEP = 2;
const EPS = 1e-6;
/** Max automatic transitions per cuelist per frame (guards zero-time follow/link loops). */
const MAX_CHAIN = 64;

const CATEGORY_INDEX: Record<string, number> = {
  Intensity: 0,
  Position: 1,
  Color: 2,
  Beam: 3,
  Control: 4,
};
/**
 * Per-slot flags packed in one byte (`slotMeta`): bit 0 = discrete (snap), bits 1..3 = category
 * index, bit 7 = intensity (so `meta >= META_INTENSITY` tests it).
 */
const META_INTENSITY = 128;

export interface PlaybackOptions {
  /**
   * Cuelist states and the tempo: on every transition, on every tempo change and at most every
   * 100 ms while something animates (fades, triggers, effects).
   */
  onPlayback?: (states: CuelistRuntimeState[], programVersion: number, tempo: TempoState) => void;
  onCueEvent?: (event: CueEvent) => void;
  /** Non-fatal problems (unknown cuelist, deleted cue after a reload, ...). */
  onNotice?: (message: string) => void;
  /**
   * Allocate the published slot-value array for `slotCount` slots. The worker returns a view
   * of a fresh `SharedArrayBuffer` and tells the host about it. Default: a plain array.
   */
  createSlotBuffer?: (slotCount: number, programVersion: number) => Float32Array;
  /** Added to frame time to get a wall-clock `at` for cue events. Default: now - monotonic now. */
  wallOffsetMs?: number;
  /**
   * Use the bulk cue rebase when a cue sets every slot of its cuelist (default true). The result
   * is identical to the per-slot rebase; `false` exists so tests can check exactly that.
   */
  fastRebase?: boolean;
}

/** Global tempo as reported by the engine. */
export interface TempoState {
  bpm: number;
  /** Fractional part of the beat counter, 0..1 (0 = on the beat). */
  beatPhase: number;
}

/** Cuelist state used to resume after a worker restart (see `EngineState`). */
export interface RestoredCuelist {
  cuelistId: string;
  cueId: string | null;
  cueIndex: number;
}

type Command =
  | { kind: 'load'; prepared: PreparedProgram }
  | { kind: 'go'; cuelistId: string; by: ActorSummary | undefined }
  | { kind: 'back'; cuelistId: string; by: ActorSummary | undefined }
  | { kind: 'pause'; cuelistId: string; paused: boolean | undefined }
  | {
      kind: 'jump';
      cuelistId: string;
      cueIndex: number;
      by: ActorSummary | undefined;
      direct: boolean;
    }
  | {
      kind: 'release';
      cuelistId: string;
      timeSec: number | undefined;
      by: ActorSummary | undefined;
    }
  | { kind: 'releaseAll'; timeSec: number | undefined; by: ActorSummary | undefined }
  | { kind: 'master'; cuelistId: string; level: number }
  | { kind: 'programmer'; values: SlotValues; fadeSec: number }
  | { kind: 'clearProgrammer'; fadeSec: number }
  | { kind: 'parked'; values: SlotValues }
  | { kind: 'restore'; cuelist: RestoredCuelist }
  | { kind: 'tempo'; bpm: number; beatPhase: number | undefined }
  | { kind: 'tap'; at: number | undefined }
  | { kind: 'programmerFx'; effects: ProgramEffect[]; instant: boolean };

/** Runtime state of one cuelist (arrays are indexed by the cuelist's *local* slot index). */
class CuelistRt {
  readonly def: ProgramCuelist;
  readonly index: number;
  readonly htp: boolean;
  readonly releaseHold: boolean;
  /** Global slot index per local index (the union of all cue slots), ascending. */
  readonly localSlots: Int32Array;
  /** Global slot index -> local index, or -1. */
  readonly localOf: Int32Array;
  /** Per cue, per entry of `cue.slots`: the local index. */
  readonly cueLocal: Int32Array[];
  /** Per cue, per entry of `cue.slots`: `slotMeta` of that slot (see `META_*`). */
  readonly cueMeta: Uint8Array[];
  /** Per cue: it sets every slot of the union, so a fire leaves no leftover claims. */
  readonly cueFull: boolean[];
  /** Per full cue: its values in local order (a fire copies it into `to`); null otherwise. */
  readonly cueToLocal: (Float32Array | null)[];
  /**
   * Locals are ordered: intensity slots `[0, intCount)`, then the others sorted by timing key
   * (`keyStart[key] .. keyStart[key + 1]`, keys 4..13), each ascending by slot index.
   */
  readonly intCount: number;
  readonly keyStart: Int32Array;
  /** `slotMeta` per local. */
  readonly localMeta: Uint8Array;
  /** Fixtures with a local slot: locals `fixLocals[fixStart[j] .. fixStart[j + 1])`, intensity first. */
  readonly fixStart: Int32Array;
  readonly fixIntEnd: Int32Array;
  readonly fixLocals: Int32Array;
  /** Locals given a mark transition since the last cue fire (their group is a mark group). */
  readonly markList: Int32Array;
  readonly markVal: Float32Array;
  markCount = 0;
  /** Some claim may have `dropAtEnd` set (conservative). */
  hasDrops = false;

  /**
   * While settled (`grp` 0) the current value is `from` and `to` equals it (invariant relied on
   * by `fireFast`); during a transition `from` is where it started.
   */
  from: Float32Array;
  to: Float32Array;
  /** Transition group per local slot; 0 = settled at `from`. */
  readonly grp: Uint8Array;
  readonly claim: Uint8Array;
  readonly dropAtEnd: Uint8Array;
  readonly stamp: Int32Array;
  readonly claimPos: Int32Array;
  readonly claimList: Int32Array;
  claimCount = 0;
  stampCounter = 0;

  // Transition groups (index 0 unused).
  readonly gT0 = new Float64Array(MAX_GROUPS);
  readonly gT1 = new Float64Array(MAX_GROUPS);
  readonly gP = new Float64Array(MAX_GROUPS);
  readonly gKind = new Uint8Array(MAX_GROUPS);
  readonly gDone = new Uint8Array(MAX_GROUPS);
  readonly gDrop = new Uint8Array(MAX_GROUPS);
  nextGroup = GROUP_DYNAMIC;
  /** Groups that have not reached their end yet (the cuelist is animating while > 0). */
  busyGroups = 0;

  readonly linkTaken: Int32Array;

  /** Running effects of this cuelist (one state per distinct effect id over all its cues). */
  readonly fx: FxSet;
  /** Per cue, per effect: index into `fx.states`. */
  readonly cueFx: Int32Array[];
  /** Per effect definition: its slots outside this cuelist's local slots (see `FxState.outside`). */
  readonly fxOutside = new Map<ProgramEffect, Int32Array>();

  master: number;
  active = false;
  releasing = false;
  /** Activation order for LTP at equal priority (higher = more recent). */
  seq = 0;
  cueIndex = -1;
  startMs = 0;
  /** When the cuelist started (NaN = not running): synced effects count from here (SPEC §6). */
  originMs = Number.NaN;
  originBeat = 0;
  completeAt = 0;
  completed = true;
  /** When the next automatic cue fires (Infinity = none). */
  triggerAt = Infinity;
  releaseStartMs = 0;
  releaseAt = 0;
  releaseCueId: string | null = null;
  /** Who started the active cue and who released the list; null when it happened by itself. */
  startedBy: ActorSummary | null = null;
  releasedBy: ActorSummary | null = null;
  /** The active cue was started by Back or by going straight to it. */
  direct = false;
  /** How full (0..1) the released cue's fill was when the release started (for the GUI). */
  releaseFrom = 1;
  /**
   * Pause: the cuelist's fades, release fade and follow/wait timer are frozen at `pausedAt`
   * (the frame time of the pause); Resume shifts every one of its times by the paused span.
   */
  paused = false;
  pausedAt = 0;
  /** The running transition is a Back: the cue it landed on counts as reached (fill 1). */
  backing = false;
  /** Back: the cue that was left (-1 = none) and how full its fill was when it left. */
  leavingIdx = -1;
  leavingFrom = 1;
  /** Fixtures that received a mark (move-in-black) at the last cue completion. */
  lastMarked = 0;

  constructor(
    def: ProgramCuelist,
    index: number,
    slotCount: number,
    slotMeta: Uint8Array,
    fixtureOf: Int32Array,
    fixtureCount: number,
  ) {
    this.def = def;
    this.index = index;
    this.htp = def.intensityMerge === 'HTP';
    this.releaseHold = def.unrecordedFixtures === 'hold';
    this.master = def.masterLevel;
    this.gT0.fill(-Infinity);
    this.gT1.fill(-Infinity);
    this.gDone.fill(1);

    const marker = new Uint8Array(slotCount);
    for (const cue of def.cues)
      for (let k = 0; k < cue.slots.length; k++) marker[cue.slots[k]!] = 1;
    let n = 0;
    let nInt = 0;
    const keyCount = new Int32Array(KEY_END + 1);
    for (let s = 0; s < slotCount; s++) {
      if (marker[s] !== 1) continue;
      n++;
      const m = slotMeta[s]!;
      if (m >= META_INTENSITY) nInt++;
      else keyCount[KEY_FIRST + (m & 15)]!++;
    }
    this.intCount = nInt;
    this.keyStart = new Int32Array(KEY_END + 1);
    const keyNext = new Int32Array(KEY_END + 1);
    let at = nInt;
    for (let key = KEY_FIRST; key < KEY_END; key++) {
      this.keyStart[key] = keyNext[key] = at;
      at += keyCount[key]!;
    }
    this.keyStart[KEY_END] = at;
    this.localSlots = new Int32Array(n);
    this.localOf = new Int32Array(slotCount).fill(-1);
    this.localMeta = new Uint8Array(n);
    let li = 0;
    for (let s = 0; s < slotCount; s++) {
      if (marker[s] !== 1) continue;
      const m = slotMeta[s]!;
      const l = m >= META_INTENSITY ? li++ : keyNext[KEY_FIRST + (m & 15)]!++;
      this.localSlots[l] = s;
      this.localOf[s] = l;
      this.localMeta[l] = m;
    }
    this.cueLocal = def.cues.map((cue) => {
      const local = new Int32Array(cue.slots.length);
      for (let k = 0; k < cue.slots.length; k++) local[k] = this.localOf[cue.slots[k]!]!;
      return local;
    });
    this.cueMeta = def.cues.map((cue) => {
      const meta = new Uint8Array(cue.slots.length);
      for (let k = 0; k < cue.slots.length; k++) meta[k] = slotMeta[cue.slots[k]!]!;
      return meta;
    });
    this.cueFull = def.cues.map((cue) => cue.slots.length === n);
    this.cueToLocal = def.cues.map((cue, c) => {
      if (!this.cueFull[c]) return null;
      const toLocal = new Float32Array(n);
      const local = this.cueLocal[c]!;
      for (let k = 0; k < local.length; k++) toLocal[local[k]!] = cue.values[k]!;
      return toLocal;
    });

    // Fixture -> locals (CSR over the fixtures that have any), intensity first.
    const perFixture = new Int32Array(fixtureCount + 1);
    for (let l = 0; l < n; l++) perFixture[fixtureOf[this.localSlots[l]!]! + 1]!++;
    let listed = 0;
    for (let f = 0; f < fixtureCount; f++) if (perFixture[f + 1]! > 0) listed++;
    this.fixStart = new Int32Array(listed + 1);
    this.fixIntEnd = new Int32Array(listed);
    this.fixLocals = new Int32Array(n);
    const fixSlot = new Int32Array(fixtureCount).fill(-1);
    let j = 0;
    for (let f = 0; f < fixtureCount; f++) {
      if (perFixture[f + 1]! === 0) continue;
      fixSlot[f] = j;
      this.fixStart[j + 1] = this.fixStart[j]! + perFixture[f + 1]!;
      j++;
    }
    const fill = this.fixStart.slice(0, listed);
    for (let l = 0; l < nInt; l++)
      this.fixLocals[fill[fixSlot[fixtureOf[this.localSlots[l]!]!]!]!++] = l;
    for (let jj = 0; jj < listed; jj++) this.fixIntEnd[jj] = fill[jj]!;
    for (let l = nInt; l < n; l++)
      this.fixLocals[fill[fixSlot[fixtureOf[this.localSlots[l]!]!]!]!++] = l;
    this.markList = new Int32Array(n);
    this.markVal = new Float32Array(n);
    this.from = new Float32Array(n);
    this.to = new Float32Array(n);
    this.grp = new Uint8Array(n);
    this.claim = new Uint8Array(n);
    this.dropAtEnd = new Uint8Array(n);
    this.stamp = new Int32Array(n);
    this.claimPos = new Int32Array(n);
    this.claimList = new Int32Array(n);
    this.linkTaken = new Int32Array(def.cues.length);

    const fxIds: string[] = [];
    this.cueFx = def.cues.map((cue) => {
      const indexes = new Int32Array(cue.effects.length);
      cue.effects.forEach((effect, j) => {
        let at = fxIds.indexOf(effect.id);
        if (at < 0) at = fxIds.push(effect.id) - 1;
        indexes[j] = at;
      });
      return indexes;
    });
    this.fx = new FxSet(fxIds);
  }
}

/**
 * Everything derived from a program that does not depend on the running state: static per-slot
 * tables, per-frame and programmer/parked arrays at the program's size, and a fresh runtime per
 * cuelist (with the per-cue lookups). Built by {@link prepareProgram} when the program arrives
 * (between frames); installing it at the start of a frame is then cheap.
 */
interface PreparedProgram {
  program: PlaybackProgram;
  slotKeys: string[];
  defaults: Float32Array;
  isIntensity: Uint8Array;
  isSnap: Uint8Array;
  category: Uint8Array;
  slotMeta: Uint8Array;
  invert: Uint8Array;
  offset: Float64Array;
  curve: Uint8Array;
  scaledBy: Int32Array;
  outIndex: Int32Array;
  outBytes: Uint8Array;
  fixtureOf: Int32Array;
  fixStart: Int32Array;
  fixSlots: Int32Array;
  fixIntEnd: Int32Array;
  intensityList: Int32Array;
  scaledList: Int32Array;
  transformList: Int32Array;
  outList: Int32Array;
  /** Slots addressing a universe/channel the engine does not have. */
  skipped: number;
  layer: Float32Array;
  cur: Float32Array;
  mergePrio: Int32Array;
  pClaim: Uint8Array;
  pCurVal: Float32Array;
  pCurMix: Float32Array;
  pFromVal: Float32Array;
  pToVal: Float32Array;
  pFromMix: Float32Array;
  pToMix: Float32Array;
  pT0: Float64Array;
  pT1: Float64Array;
  pBusy: Uint8Array;
  pPos: Int32Array;
  pList: Int32Array;
  kClaim: Uint8Array;
  kVal: Float32Array;
  kList: Int32Array;
  fxVal: Float32Array;
  fxStamp: Int32Array;
  fxList: Int32Array;
  cuelists: CuelistRt[];
}

function prepareProgram(program: PlaybackProgram, universeCount: number): PreparedProgram {
  const slots = program.slots;
  const n = slots.length;
  const slotKeys = new Array<string>(n);
  const defaults = new Float32Array(n);
  const isIntensity = new Uint8Array(n);
  const isSnap = new Uint8Array(n);
  const category = new Uint8Array(n);
  const slotMeta = new Uint8Array(n);
  const invert = new Uint8Array(n);
  const offset = new Float64Array(n);
  const curve = new Uint8Array(n);
  const scaledBy = new Int32Array(n).fill(-1);
  const outIndex = new Int32Array(n).fill(-1);
  const outBytes = new Uint8Array(n);
  const fixtureOf = new Int32Array(n);
  const fixtureIndex = new Map<string, number>();
  const intensityList: number[] = [];
  const scaledList: number[] = [];
  const transformList: number[] = [];
  const outList: number[] = [];
  let skipped = 0;
  let lastFixtureId: string | null = null;
  let lastFixture = -1;
  for (let s = 0; s < n; s++) {
    const slot = slots[s]!;
    slotKeys[s] = slot.key;
    defaults[s] = slot.default;
    isIntensity[s] = slot.intensity ? 1 : 0;
    isSnap[s] = slot.snap ? 1 : 0;
    category[s] = CATEGORY_INDEX[slot.category] ?? 4;
    slotMeta[s] = (slot.intensity ? META_INTENSITY : 0) | (category[s]! << 1) | (slot.snap ? 1 : 0);
    invert[s] = slot.invert ? 1 : 0;
    offset[s] = Number.isFinite(slot.offset) ? slot.offset : 0;
    curve[s] = slot.curve;
    scaledBy[s] = slot.scaledBy;
    // Slots of a fixture are normally contiguous: only look the fixture up when it changes.
    if (slot.fixtureId !== lastFixtureId) {
      lastFixtureId = slot.fixtureId;
      let f = fixtureIndex.get(lastFixtureId);
      if (f === undefined) {
        f = fixtureIndex.size;
        fixtureIndex.set(lastFixtureId, f);
      }
      lastFixture = f;
    }
    fixtureOf[s] = lastFixture;
    if (slot.intensity) intensityList.push(s);
    if (slot.scaledBy >= 0) scaledList.push(s);
    if (slot.invert || offset[s] !== 0 || (slot.intensity && slot.curve !== 0))
      transformList.push(s);
    if (slot.universe > 0) {
      const bytes = slot.resolution / 8;
      if (slot.universe > universeCount || slot.address < 1 || slot.address + bytes - 1 > 512) {
        skipped++;
      } else {
        outIndex[s] = (slot.universe - 1) * CHANNELS_PER_UNIVERSE + slot.address - 1;
        outBytes[s] = bytes;
        outList.push(s);
      }
    }
  }

  // Fixture -> slots (CSR).
  const fixtureCount = fixtureIndex.size;
  const fixStart = new Int32Array(fixtureCount + 1);
  for (let s = 0; s < n; s++) fixStart[fixtureOf[s]! + 1]!++;
  for (let f = 0; f < fixtureCount; f++) fixStart[f + 1]! += fixStart[f]!;
  const fixSlots = new Int32Array(n);
  const fixIntEnd = new Int32Array(fixtureCount);
  const fill = fixStart.slice(0, fixtureCount);
  for (let s = 0; s < n; s++) {
    if (isIntensity[s] === 1) fixSlots[fill[fixtureOf[s]!]!++] = s;
  }
  for (let f = 0; f < fixtureCount; f++) fixIntEnd[f] = fill[f]!;
  for (let s = 0; s < n; s++) {
    if (isIntensity[s] !== 1) fixSlots[fill[fixtureOf[s]!]!++] = s;
  }

  const layer = new Float32Array(n);
  layer.set(defaults);
  return {
    program,
    slotKeys,
    defaults,
    isIntensity,
    isSnap,
    category,
    slotMeta,
    invert,
    curve,
    offset,
    scaledBy,
    outIndex,
    outBytes,
    fixtureOf,
    fixStart,
    fixSlots,
    fixIntEnd,
    intensityList: Int32Array.from(intensityList),
    scaledList: Int32Array.from(scaledList),
    transformList: Int32Array.from(transformList),
    outList: Int32Array.from(outList),
    skipped,
    layer,
    cur: new Float32Array(n),
    mergePrio: new Int32Array(n).fill(NO_PRIORITY),
    pClaim: new Uint8Array(n),
    pCurVal: new Float32Array(n),
    pCurMix: new Float32Array(n),
    pFromVal: new Float32Array(n),
    pToVal: new Float32Array(n),
    pFromMix: new Float32Array(n),
    pToMix: new Float32Array(n),
    pT0: new Float64Array(n),
    pT1: new Float64Array(n),
    pBusy: new Uint8Array(n),
    pPos: new Int32Array(n),
    pList: new Int32Array(n),
    kClaim: new Uint8Array(n),
    kVal: new Float32Array(n),
    kList: new Int32Array(n),
    fxVal: new Float32Array(n),
    fxStamp: new Int32Array(n),
    fxList: new Int32Array(n),
    cuelists: program.cuelists.map(
      (def, index) => new CuelistRt(def, index, n, slotMeta, fixtureOf, fixtureCount),
    ),
  };
}

export class PlaybackEngine {
  /** Number of slots in the loaded program (0 before the first `loadProgram`). */
  slotCount = 0;
  programVersion = 0;
  /** Published merged slot values (post-masters, pre virtual dimmer and output transform). */
  published: Float32Array = new Float32Array(0);
  /** Last frame needed computing (false = skipped as quiescent). Informational. */
  computedLastFrame = false;
  /** Epoch offset for cue event timestamps. */
  wallOffsetMs: number;

  private readonly base: Uint8Array;
  private readonly universeCount: number;
  private readonly onPlayback: PlaybackOptions['onPlayback'];
  private readonly onCueEvent: PlaybackOptions['onCueEvent'];
  /** Who sent the command being executed; null outside commands (follows, links). */
  private commandBy: ActorSummary | null = null;
  /** The command being executed is Back or a jump somebody asked for. */
  private commandDirect = false;
  private readonly onNotice: PlaybackOptions['onNotice'];
  private readonly createSlotBuffer: NonNullable<PlaybackOptions['createSlotBuffer']>;
  private readonly fastRebase: boolean;

  private program: PlaybackProgram | null = null;
  private queue: Command[] = [];
  /** Callers waiting for the pre-master values of the next frame. */
  private preMasterRequests: ((reply: PreMasterValues) => void)[] = [];
  /** Frame time (ms) and Grand Master x Blackout factor: set by the pipeline before each frame. */
  frameT = 0;
  scale = 1;

  // ---- static per-slot data
  private slotKeys: string[] = [];
  private defaults: Float32Array = new Float32Array(0);
  private isIntensity: Uint8Array = new Uint8Array(0);
  private isSnap: Uint8Array = new Uint8Array(0);
  private category: Uint8Array = new Uint8Array(0);
  private slotMeta: Uint8Array = new Uint8Array(0);
  private invert: Uint8Array = new Uint8Array(0);
  private offset: Float64Array = new Float64Array(0);
  private curve: Uint8Array = new Uint8Array(0);
  private scaledBy: Int32Array = new Int32Array(0);
  private outIndex: Int32Array = new Int32Array(0);
  private outBytes: Uint8Array = new Uint8Array(0);
  private fixtureOf: Int32Array = new Int32Array(0);
  private fixStart: Int32Array = new Int32Array(1);
  /** Slots grouped by fixture, intensity slots first; `fixIntEnd[f]` ends the intensity part. */
  private fixSlots: Int32Array = new Int32Array(0);
  private fixIntEnd: Int32Array = new Int32Array(0);
  private intensityList: Int32Array = new Int32Array(0);
  private scaledList: Int32Array = new Int32Array(0);
  private transformList: Int32Array = new Int32Array(0);
  private outList: Int32Array = new Int32Array(0);
  /** Counts installed programs; the input layer rebuilds its intensity mask when it changes. */
  programRevision = 0;

  // ---- per-frame arrays
  private layer: Float32Array = new Float32Array(0);
  private cur: Float32Array = new Float32Array(0);
  private mergePrio: Int32Array = new Int32Array(0);

  // ---- cuelists
  private cuelists: CuelistRt[] = [];
  private cuelistById = new Map<string, CuelistRt>();
  private order: Int32Array = new Int32Array(0);
  private orderCount = 0;
  private orderDirty = true;
  private activeCount = 0;
  private seqCounter = 0;
  private settings = { backTimeSec: null as number | null, snapAt: 0 as 0 | 0.5 };

  // ---- programmer
  private pClaim: Uint8Array = new Uint8Array(0);
  private pCurVal: Float32Array = new Float32Array(0);
  private pCurMix: Float32Array = new Float32Array(0);
  private pFromVal: Float32Array = new Float32Array(0);
  private pToVal: Float32Array = new Float32Array(0);
  private pFromMix: Float32Array = new Float32Array(0);
  private pToMix: Float32Array = new Float32Array(0);
  private pT0: Float64Array = new Float64Array(0);
  private pT1: Float64Array = new Float64Array(0);
  private pBusy: Uint8Array = new Uint8Array(0);
  private pPos: Int32Array = new Int32Array(0);
  private pList: Int32Array = new Int32Array(0);
  private pCount = 0;
  private pBusyCount = 0;

  // ---- parked
  private kClaim: Uint8Array = new Uint8Array(0);
  private kVal: Float32Array = new Float32Array(0);
  private kList: Int32Array = new Int32Array(0);
  private kCount = 0;

  // ---- tempo and effects
  private readonly tempo = new TempoClock();
  /** Programmer effects (dynamic set; slot indexes refer to the loaded program). */
  private pfx = new FxSet();
  /** Scratch for one cuelist's effect pass: value per slot, valid where `fxStamp === fxStampNow`. */
  private fxVal: Float32Array = new Float32Array(0);
  private fxStamp: Int32Array = new Int32Array(0);
  private fxList: Int32Array = new Int32Array(0);
  private fxStampNow = 0;
  /** Some effect (cuelist or programmer) is alive: the frame always computes. */
  private fxAlive = false;

  // ---- change tracking
  private forceCompute = true;
  private computeFrame = true;
  private lastScale = 1;
  private stateDirty = false;
  private lastReportAt = -Infinity;
  private reporting = false;

  // ---- scratch timing for the cue being fired
  // Selector: 0 intensity up, 1 intensity down, 2..6 non-intensity category.
  private readonly selT0 = new Float64Array(7);
  private readonly selFade = new Float64Array(7);
  /** Group per (selector * 2 + discrete) for the cue being fired / the mark being applied. */
  private readonly keyGroup = new Int8Array(14);
  private readonly leftGroup = new Int8Array(14);
  private curveKind = KIND_LINEAR;
  private fastUsed = 0;
  private leftoverEnd = -Infinity;
  private snapFraction = 0;

  constructor(universeCount: number, base: Uint8Array, options: PlaybackOptions = {}) {
    if (base.length !== universeCount * CHANNELS_PER_UNIVERSE) {
      throw new RangeError('base must hold universeCount * 512 bytes');
    }
    this.universeCount = universeCount;
    this.base = base;
    this.onPlayback = options.onPlayback;
    this.onCueEvent = options.onCueEvent;
    this.onNotice = options.onNotice;
    this.createSlotBuffer = options.createSlotBuffer ?? ((n) => new Float32Array(n));
    this.fastRebase = options.fastRebase ?? true;
    this.wallOffsetMs = options.wallOffsetMs ?? Date.now() - performance.now();
  }

  // ====================================================================================
  // Public command API (queued; applied at the start of the next frame)
  // ====================================================================================

  loadProgram(program: PlaybackProgram): void {
    validateProgram(program);
    // The heavy part runs now (between frames); the frame only swaps the result in.
    this.queue.push({ kind: 'load', prepared: prepareProgram(program, this.universeCount) });
  }
  /** `by`, here and below, is who asked: it comes back in the cue events this causes. */
  go(cuelistId: string, by?: ActorSummary): void {
    this.queue.push({ kind: 'go', cuelistId, by });
  }
  back(cuelistId: string, by?: ActorSummary): void {
    this.queue.push({ kind: 'back', cuelistId, by });
  }
  /**
   * Pause (`true`), resume (`false`) or toggle (omitted) a cuelist's transition: its fades, its
   * release fade and its follow/wait timer freeze at the pause and carry on from there on resume.
   * Pausing a cuelist that is not moving does nothing.
   */
  pause(cuelistId: string, paused?: boolean): void {
    this.queue.push({ kind: 'pause', cuelistId, paused });
  }
  jump(cuelistId: string, cueIndex: number, by?: ActorSummary, direct = true): void {
    this.queue.push({ kind: 'jump', cuelistId, cueIndex, by, direct });
  }
  release(cuelistId: string, timeSec?: number, by?: ActorSummary): void {
    this.queue.push({ kind: 'release', cuelistId, timeSec, by });
  }
  releaseAll(timeSec?: number, by?: ActorSummary): void {
    this.queue.push({ kind: 'releaseAll', timeSec, by });
  }
  setCuelistMaster(cuelistId: string, level: number): void {
    this.queue.push({ kind: 'master', cuelistId, level });
  }
  setProgrammer(values: SlotValues, fadeSec: number): void {
    this.queue.push({ kind: 'programmer', values, fadeSec });
  }
  clearProgrammer(fadeSec: number): void {
    this.queue.push({ kind: 'clearProgrammer', fadeSec });
  }
  /** Replace the whole parked set (an empty set unparks everything). */
  setParked(values: SlotValues): void {
    this.queue.push({ kind: 'parked', values });
  }
  /** Resume a cuelist on a cue without fading (watchdog restart). Needs the program loaded. */
  restoreCuelist(cuelist: RestoredCuelist): void {
    this.queue.push({ kind: 'restore', cuelist });
  }
  /**
   * Set the global tempo (see `TempoClock`). `beatPhase` (0..1) also puts the beat counter on
   * that phase of the current beat; omit it to keep the running phase (a restart passes it).
   */
  /**
   * Ask for the merged values **before the masters**: cuelists (as if every cuelist master were
   * full), programmer and parked values, without Grand Master and Blackout, so the answer is
   * exact whatever the masters are (including 0). It is answered once, during the next frame,
   * after the commands queued before this call have been applied. Computed only on request:
   * frames without a request do no extra work and allocate nothing.
   */
  requestPreMaster(reply: (values: PreMasterValues) => void): void {
    this.preMasterRequests.push(reply);
  }

  setTempo(bpm: number, beatPhase?: number): void {
    this.queue.push({ kind: 'tempo', bpm, beatPhase });
  }
  /**
   * Tap tempo (see `TempoClock.tap`). `at` is the wall-clock epoch ms of the tap (converted with
   * `wallOffsetMs`); omit it to tap at the time of the frame that applies the command.
   */
  tapBeat(at?: number): void {
    this.queue.push({ kind: 'tap', at });
  }
  /**
   * Replace the programmer's effects (compiled against the loaded program). They run in the
   * programmer layer, after programmer values. An effect with the same id as a running one
   * continues (no phase reset); new ones fade in by `fadeInSec`, ones no longer listed fade out
   * by `fadeOutSec` (0 = stop at once). `instant` skips fade-ins (restart). An empty array
   * removes them all.
   */
  setProgrammerEffects(effects: ProgramEffect[], instant = false): void {
    this.queue.push({ kind: 'programmerFx', effects, instant });
  }

  // ====================================================================================
  // Introspection
  // ====================================================================================

  /** Runtime state of every cuelist at frame time `t` (allocates; used for reporting/tests). */
  getStates(t: number = this.frameT): CuelistRuntimeState[] {
    return this.cuelists.map((rt) => this.stateOf(rt, t));
  }

  getState(cuelistId: string, t: number = this.frameT): CuelistRuntimeState | null {
    const rt = this.cuelistById.get(cuelistId);
    return rt ? this.stateOf(rt, t) : null;
  }

  /** Fixtures that received a mark at the last cue completion of a cuelist (tests/diagnostics). */
  markedFixtures(cuelistId: string): number {
    return this.cuelistById.get(cuelistId)?.lastMarked ?? 0;
  }

  /** The cuelist's own current value for a slot (pre-master), or null when it does not claim it. */
  cuelistValue(cuelistId: string, slot: number): number | null {
    const rt = this.cuelistById.get(cuelistId);
    if (!rt) return null;
    const l = rt.localOf[slot] ?? -1;
    if (l < 0 || rt.claim[l] === 0) return null;
    this.refreshP(rt, this.timeOf(rt));
    return this.valueOf(rt, l);
  }

  get currentProgram(): PlaybackProgram | null {
    return this.program;
  }

  /** The tempo as of the last frame. */
  getTempo(): TempoState {
    return { bpm: this.tempo.bpm, beatPhase: this.tempo.beatPhase };
  }

  /** Fade level (0..1) of a running cuelist effect, or null when it is not running. */
  cuelistEffectLevel(cuelistId: string, effectId: string): number | null {
    const state = this.cuelistById.get(cuelistId)?.fx.get(effectId);
    return state?.alive ? state.level : null;
  }

  /** Fade level (0..1) of a running programmer effect, or null when it is not running. */
  programmerEffectLevel(effectId: string): number | null {
    for (const state of this.pfx.states)
      if (state.id === effectId && state.alive) return state.level;
    return null;
  }

  // ====================================================================================
  // Stage entry points (called by the pipeline in this order)
  // ====================================================================================

  /** Stage `defaults`: apply queued commands and timers for frame time `t`, reset to defaults. */
  stageDefaults(): void {
    // Time and master scale arrive through fields (`frameT`, `scale`, set by the pipeline):
    // passing fresh doubles as call arguments would box them (a heap number per call).
    const t = this.frameT;
    const scale = this.scale;
    this.tempo.advance(t);
    if (this.queue.length > 0) this.drain(t);
    if (this.activeCount > 0) this.processEvents();
    this.advanceEffects(t);
    this.maybeReport();

    // Effects are always animating: an alive effect keeps the frame computing.
    let compute =
      this.forceCompute || scale !== this.lastScale || this.pBusyCount > 0 || this.fxAlive;
    if (!compute) {
      for (let i = 0; i < this.orderCount; i++) {
        if (this.cuelists[this.order[i]!]!.busyGroups > 0) {
          compute = true;
          break;
        }
      }
    }
    // A list that is active but not in `order` yet (order is rebuilt below) also computes.
    if (this.orderDirty) compute = true;
    this.computeFrame = compute;
    this.computedLastFrame = compute;
    if (!compute) return;
    this.forceCompute = false;
    this.lastScale = scale;
    this.layer.set(this.defaults);
    this.mergePrio.fill(NO_PRIORITY);
  }

  /** Stage `cuelists`: advance transitions and merge active cuelists by priority. */
  stageCuelists(): void {
    if (!this.computeFrame) return;
    if (this.orderDirty) this.rebuildOrder();
    const { layer, mergePrio } = this;
    for (let o = 0; o < this.orderCount; o++) {
      const rt = this.cuelists[this.order[o]!]!;
      this.advanceGroups(rt);
      if (rt.fx.aliveCount > 0) {
        this.mergeListWithEffects(rt, o === 0);
        continue;
      }
      const prio = rt.def.priority;
      const htp = rt.htp;
      const master = rt.master;
      const { localSlots, grp, from, to, gP, intCount } = rt;
      // The lowest list in the order starts from an empty merge (`mergePrio` is reset every
      // frame), so its intensity needs no comparison. Locals are ordered intensity first.
      const first = o === 0;
      if (rt.claimCount === localSlots.length) {
        // Dense: every local slot is claimed, so walk them in order (no claim list).
        for (let l = 0; l < intCount; l++) {
          const g = grp[l]!;
          const f = from[l]!;
          const v = (g === 0 ? f : f + (to[l]! - f) * gP[g]!) * master;
          const s = localSlots[l]!;
          if (first) {
            layer[s] = v;
            mergePrio[s] = prio;
          } else {
            const p = mergePrio[s]!;
            if (p === NO_PRIORITY || prio > p) {
              layer[s] = v;
              mergePrio[s] = prio;
            } else if (htp) {
              if (v > layer[s]!) layer[s] = v;
            } else {
              layer[s] = v;
            }
          }
        }
        for (let l = intCount, n = localSlots.length; l < n; l++) {
          const g = grp[l]!;
          const f = from[l]!;
          // non-intensity: later lists (higher priority / more recent) overwrite
          layer[localSlots[l]!] = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        }
        continue;
      }
      const claimList = rt.claimList;
      for (let i = rt.claimCount - 1; i >= 0; i--) {
        const l = claimList[i]!;
        const g = grp[l]!;
        const f = from[l]!;
        let v = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        const s = localSlots[l]!;
        if (l < intCount) {
          v *= master;
          const p = mergePrio[s]!;
          if (p === NO_PRIORITY || prio > p) {
            layer[s] = v;
            mergePrio[s] = prio;
          } else if (htp) {
            if (v > layer[s]!) layer[s] = v;
          } else {
            layer[s] = v;
          }
        } else {
          layer[s] = v;
        }
      }
    }
  }

  /**
   * `mergeListWithEffects` for a dense list (it claims every one of its local slots; the common
   * case), with the same semantics but sequential passes instead of per-entry lookups:
   *
   * 1. every local slot's own value goes into the scratch `fxVal` (slot-indexed);
   * 2. slots an alive effect drives that the list has no local slot for ("outside") get their
   *    base there too (0 for intensity, else what the stack below shows); repeats are harmless;
   * 3. the effects run in place on `fxVal`, in pool order (so they stack);
   * 4. the locals are merged from `fxVal` exactly like the plain dense merge, then the outside
   *    slots (a slot touched twice merges twice, which HTP/LTP make idempotent).
   */
  private mergeListDenseFx(rt: CuelistRt, first: boolean): void {
    const t = this.frameT;
    const beats = this.tempo.beats;
    const { fxVal, layer, mergePrio, isIntensity } = this;
    const { grp, from, to, gP, localSlots, intCount } = rt;
    const states = rt.fx.states;
    const n = localSlots.length;
    for (let l = 0; l < n; l++) {
      const g = grp[l]!;
      const f = from[l]!;
      fxVal[localSlots[l]!] = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
    }
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      const outside = state.outside;
      if (!state.alive || outside === null) continue;
      for (let j = 0; j < outside.length; j++) {
        const s = outside[j]!;
        fxVal[s] = isIntensity[s] === 1 ? 0 : layer[s]!;
      }
    }
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      if (!state.alive) continue;
      const def = state.def!;
      const rate = def.rate;
      fxArgs[0] =
        rate.mode === 'hz'
          ? ((t - state.startMs) / 1000) * rate.hz
          : (beats - state.beat0) * rate.multiplier;
      fxArgs[1] = state.level;
      applyEffectArgs(def, fxArgs, fxVal, fxVal);
    }

    const prio = rt.def.priority;
    const htp = rt.htp;
    const master = rt.master;
    for (let l = 0; l < intCount; l++) {
      const s = localSlots[l]!;
      const v = fxVal[s]! * master;
      if (first) {
        layer[s] = v;
        mergePrio[s] = prio;
      } else {
        const p = mergePrio[s]!;
        if (p === NO_PRIORITY || prio > p) {
          layer[s] = v;
          mergePrio[s] = prio;
        } else if (htp) {
          if (v > layer[s]!) layer[s] = v;
        } else {
          layer[s] = v;
        }
      }
    }
    for (let l = intCount; l < n; l++) {
      const s = localSlots[l]!;
      layer[s] = fxVal[s]!;
    }
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      const outside = state.outside;
      if (!state.alive || outside === null) continue;
      for (let j = 0; j < outside.length; j++) {
        const s = outside[j]!;
        if (isIntensity[s] === 1) {
          const v = fxVal[s]! * master;
          const p = mergePrio[s]!;
          if (p === NO_PRIORITY || prio > p) {
            layer[s] = v;
            mergePrio[s] = prio;
          } else if (htp) {
            if (v > layer[s]!) layer[s] = v;
          } else {
            layer[s] = v;
          }
        } else {
          layer[s] = fxVal[s]!;
        }
      }
    }
  }

  /**
   * One cuelist with running effects (SPEC §5.1, §6): the effects run in the cuelist's layer,
   * after the list's own values and before the merge. For every slot an alive effect drives, the
   * underlying value is the list's own current value (when it claims the slot), else what the
   * stack below shows (non-intensity) or 0 (intensity, like HTP fade-ins); several effects on one
   * slot stack in pool order (the order the ids first appear in the cuelist). The result then
   * goes through the normal intensity master and the HTP/LTP/priority merge exactly like a
   * value, so a cuelist master scales the effect's intensity and an effect on a slot the list
   * does not claim still merges.
   */
  private mergeListWithEffects(rt: CuelistRt, first: boolean): void {
    if (rt.claimCount === rt.localSlots.length) {
      this.mergeListDenseFx(rt, first);
      return;
    }
    const t = this.frameT;
    const beats = this.tempo.beats;
    if (this.fxStampNow >= 0x7fffffff - 2) {
      this.fxStamp.fill(0);
      this.fxStampNow = 0;
    }
    const stamp = ++this.fxStampNow;
    const { fxVal, fxStamp, fxList, layer, mergePrio, isIntensity } = this;
    const { localOf, claim, grp, from, to, gP, localSlots, claimList, intCount } = rt;
    let count = 0;
    const states = rt.fx.states;
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      if (!state.alive) continue;
      const def = state.def!;
      const slots = def.slots;
      // Pass 1: the underlying value of every slot touched for the first time (the evaluator
      // then works in place on `fxVal`, so effects stack in order).
      for (let k = 0; k < slots.length; k++) {
        const s = slots[k]!;
        if (fxStamp[s] === stamp) continue;
        const l = localOf[s]!;
        if (l >= 0 && claim[l] === 1) {
          const g = grp[l]!;
          const f = from[l]!;
          fxVal[s] = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        } else {
          fxVal[s] = isIntensity[s] === 1 ? 0 : layer[s]!;
        }
        fxStamp[s] = stamp;
        fxList[count++] = s;
      }
      // Pass 2: the shared evaluator, one call per effect (no per-entry call arguments: V8 boxes
      // fractional doubles passed to calls that are not inlined).
      const rate = def.rate;
      fxArgs[0] =
        rate.mode === 'hz'
          ? ((t - state.startMs) / 1000) * rate.hz
          : (beats - state.beat0) * rate.multiplier;
      fxArgs[1] = state.level;
      applyEffectArgs(def, fxArgs, fxVal, fxVal);
    }

    const prio = rt.def.priority;
    const htp = rt.htp;
    const master = rt.master;
    if (rt.claimCount === localSlots.length) {
      // Dense (every local slot claimed): walk the locals in order, as the plain merge does.
      for (let l = 0; l < intCount; l++) {
        const s = localSlots[l]!;
        let v: number;
        if (fxStamp[s] === stamp) {
          v = fxVal[s]!;
        } else {
          const g = grp[l]!;
          const f = from[l]!;
          v = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        }
        v *= master;
        if (first) {
          layer[s] = v;
          mergePrio[s] = prio;
        } else {
          const p = mergePrio[s]!;
          if (p === NO_PRIORITY || prio > p) {
            layer[s] = v;
            mergePrio[s] = prio;
          } else if (htp) {
            if (v > layer[s]!) layer[s] = v;
          } else {
            layer[s] = v;
          }
        }
      }
      for (let l = intCount, n = localSlots.length; l < n; l++) {
        const s = localSlots[l]!;
        if (fxStamp[s] === stamp) {
          layer[s] = fxVal[s]!;
        } else {
          const g = grp[l]!;
          const f = from[l]!;
          layer[s] = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        }
      }
    } else {
      for (let i = rt.claimCount - 1; i >= 0; i--) {
        const l = claimList[i]!;
        const s = localSlots[l]!;
        let v: number;
        if (fxStamp[s] === stamp) {
          v = fxVal[s]!;
        } else {
          const g = grp[l]!;
          const f = from[l]!;
          v = g === 0 ? f : f + (to[l]! - f) * gP[g]!;
        }
        if (l < intCount) {
          v *= master;
          const p = mergePrio[s]!;
          if (p === NO_PRIORITY || prio > p) {
            layer[s] = v;
            mergePrio[s] = prio;
          } else if (htp) {
            if (v > layer[s]!) layer[s] = v;
          } else {
            layer[s] = v;
          }
        } else {
          layer[s] = v;
        }
      }
    }
    // Slots an effect drives that the list does not claim.
    for (let i = 0; i < count; i++) {
      const s = fxList[i]!;
      const l = localOf[s]!;
      if (l >= 0 && claim[l] === 1) continue;
      let v = fxVal[s]!;
      if (isIntensity[s] === 1) {
        v *= master;
        const p = mergePrio[s]!;
        if (p === NO_PRIORITY || prio > p) {
          layer[s] = v;
          mergePrio[s] = prio;
        } else if (htp) {
          if (v > layer[s]!) layer[s] = v;
        } else {
          layer[s] = v;
        }
      } else {
        layer[s] = v;
      }
    }
  }

  /** Stage `programmer`: blend the programmer over the cuelist result. */
  stageProgrammer(): void {
    if (!this.computeFrame) return;
    const t = this.frameT;
    const { cur, layer } = this;
    cur.set(layer);
    for (let i = this.pCount - 1; i >= 0; i--) {
      const s = this.pList[i]!;
      if (this.pBusy[s] === 1) this.evalProgrammer(s, t);
      if (this.pClaim[s] === 0) continue;
      const mix = this.pCurMix[s]!;
      const v = this.pCurVal[s]!;
      cur[s] = mix >= 1 ? v : layer[s]! + (v - layer[s]!) * mix;
    }
    if (this.pfx.aliveCount > 0) this.applyProgrammerEffects();
  }

  /**
   * Programmer effects run on the merged value (cuelists + programmer values) and override it:
   * relative effects add to it, absolute ones replace it, blended by the fade level. Not scaled
   * by cuelist masters (they sit above the cuelists); the Grand Master still applies.
   */
  private applyProgrammerEffects(): void {
    const t = this.frameT;
    const beats = this.tempo.beats;
    const cur = this.cur;
    const states = this.pfx.states;
    for (let i = 0; i < states.length; i++) {
      const state = states[i]!;
      if (!state.alive) continue;
      const def = state.def!;
      const rate = def.rate;
      fxArgs[0] =
        rate.mode === 'hz'
          ? ((t - state.startMs) / 1000) * rate.hz
          : (beats - state.beat0) * rate.multiplier;
      fxArgs[1] = state.level;
      applyEffectArgs(def, fxArgs, cur, cur);
    }
  }

  /** Stage `parked`: absolute override. */
  stageParked(): void {
    if (!this.computeFrame) return;
    const { cur, kList, kVal } = this;
    for (let i = 0; i < this.kCount; i++) {
      const s = kList[i]!;
      cur[s] = kVal[s]!;
    }
  }

  /** Stage `masters`: Grand Master x Blackout scale every intensity slot; publish values. */
  stageMasters(): void {
    if (this.preMasterRequests.length > 0) this.answerPreMaster();
    if (!this.computeFrame) return;
    const scale = this.scale;
    if (scale !== 1) {
      const { cur, intensityList } = this;
      for (let i = 0; i < intensityList.length; i++) {
        const s = intensityList[i]!;
        cur[s] = cur[s]! * scale;
      }
    }
    this.published.set(this.cur);
  }

  /**
   * Merge this frame once more into scratch arrays with every cuelist master at full, up to and
   * including the parked stage, and hand copies to the waiting callers. It runs at the frame's
   * own time, so transitions and effects evaluate exactly as in the frame itself, and it leaves
   * the frame's arrays and masters as they were.
   */
  private answerPreMaster(): void {
    const requests = this.preMasterRequests;
    this.preMasterRequests = [];
    const { layer, cur, mergePrio, computeFrame, cuelists } = this;
    const masters = cuelists.map((rt) => rt.master);
    let merged: Float32Array;
    try {
      for (const rt of cuelists) rt.master = 1;
      this.layer = Float32Array.from(this.defaults);
      this.cur = new Float32Array(cur.length);
      this.mergePrio = new Int32Array(mergePrio.length).fill(NO_PRIORITY);
      this.computeFrame = true;
      this.stageCuelists();
      this.stageProgrammer();
      this.stageParked();
      merged = this.cur.slice(0, this.slotCount);
    } finally {
      cuelists.forEach((rt, i) => (rt.master = masters[i]!));
      this.layer = layer;
      this.cur = cur;
      this.mergePrio = mergePrio;
      this.computeFrame = computeFrame;
    }
    for (const reply of requests) {
      reply({ values: merged.slice(), programVersion: this.programVersion });
    }
  }

  /** Stage `virtualDimmer`: `scaledBy` slots are multiplied by their virtual dimmer. */
  stageVirtualDimmer(): void {
    if (!this.computeFrame) return;
    const { cur, scaledList, scaledBy } = this;
    for (let i = 0; i < scaledList.length; i++) {
      const s = scaledList[i]!;
      cur[s] = cur[s]! * cur[scaledBy[s]!]!;
    }
  }

  /**
   * Stage `outputTransform`: per slot `value + offset` (pan/tilt offset), clamp to 0..1, invert,
   * then the dimmer curve for intensity slots.
   */
  stageOutputTransform(): void {
    if (!this.computeFrame) return;
    const { cur, transformList, invert, offset, curve, isIntensity } = this;
    for (let i = 0; i < transformList.length; i++) {
      const s = transformList[i]!;
      let v = cur[s]! + offset[s]!;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      if (invert[s] === 1) v = 1 - v;
      if (isIntensity[s] === 1) {
        const c = curve[s]!;
        if (c === 1) v = v * v;
        else if (c === 2) v = v * v * (3 - 2 * v);
      }
      cur[s] = v;
    }
  }

  /**
   * Mark in `mask` (one byte per output channel, all universes) the channels that carry the first
   * (coarse) byte of an intensity slot of the loaded program: 1 there, 0 elsewhere. Used by the
   * input layer to scale an external feed by the masters only where Beacon knows a dimmer.
   */
  fillIntensityMask(mask: Uint8Array): void {
    mask.fill(0);
    const { outList, outIndex, isIntensity } = this;
    for (let i = 0; i < outList.length; i++) {
      const s = outList[i]!;
      if (isIntensity[s] === 1) mask[outIndex[s]!] = 1;
    }
  }

  /** Stage `encode`: write 8/16/24-bit big-endian values into the base universe buffer. */
  stageEncode(): void {
    if (!this.computeFrame) return;
    const { cur, outList, outIndex, outBytes, base } = this;
    for (let i = 0; i < outList.length; i++) {
      const s = outList[i]!;
      let v = cur[s]!;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      const at = outIndex[s]!;
      const n = outBytes[s]!;
      if (n === 1) {
        base[at] = (v * 255 + 0.5) | 0;
      } else if (n === 2) {
        const x = (v * 65535 + 0.5) | 0;
        base[at] = x >> 8;
        base[at + 1] = x & 255;
      } else {
        const x = (v * 16777215 + 0.5) | 0;
        base[at] = x >> 16;
        base[at + 1] = (x >> 8) & 255;
        base[at + 2] = x & 255;
      }
    }
  }

  // ====================================================================================
  // Commands
  // ====================================================================================

  private drain(t: number): void {
    const queue = this.queue;
    this.queue = [];
    for (const command of queue) {
      this.commandBy = ('by' in command ? command.by : null) ?? null;
      this.commandDirect = command.kind === 'back' || (command.kind === 'jump' && command.direct);
      try {
        this.execute(command, t);
      } catch (error) {
        this.notice(`playback command ${command.kind} failed: ${errorMessage(error)}`);
      }
      this.commandBy = null;
      this.commandDirect = false;
    }
    this.forceCompute = true;
  }

  private execute(command: Command, t: number): void {
    switch (command.kind) {
      case 'load':
        this.applyProgram(command.prepared, t);
        break;
      case 'go':
        this.cmdGo(command.cuelistId, t);
        break;
      case 'back':
        this.cmdBack(command.cuelistId, t);
        break;
      case 'pause':
        this.cmdPause(command.cuelistId, command.paused, t);
        break;
      case 'jump':
        this.cmdJump(command.cuelistId, command.cueIndex, t);
        break;
      case 'release': {
        const rt = this.find(command.cuelistId);
        if (rt) this.releaseList(rt, t, command.timeSec);
        break;
      }
      case 'releaseAll':
        for (const rt of this.cuelists) this.releaseList(rt, t, command.timeSec);
        break;
      case 'master': {
        const rt = this.find(command.cuelistId);
        if (rt) {
          rt.master = Math.min(1, Math.max(0, command.level));
          this.stateDirty = true;
        }
        break;
      }
      case 'programmer':
        this.applyProgrammer(command.values, command.fadeSec, t);
        break;
      case 'clearProgrammer':
        this.applyClearProgrammer(command.fadeSec, t);
        break;
      case 'parked':
        this.applyParked(command.values);
        break;
      case 'restore': {
        const rt = this.find(command.cuelist.cuelistId);
        if (!rt || rt.def.cues.length === 0) break;
        let idx = command.cuelist.cueId
          ? rt.def.cues.findIndex((c) => c.id === command.cuelist.cueId)
          : -1;
        if (idx < 0) idx = Math.min(Math.max(command.cuelist.cueIndex, 0), rt.def.cues.length - 1);
        this.deactivate(rt);
        rt.seq = ++this.seqCounter;
        this.snapActivate(rt, idx, t);
        break;
      }
      case 'tempo':
        this.tempo.setBpm(command.bpm);
        if (command.beatPhase !== undefined) {
          this.tempo.setPhase(command.beatPhase);
          this.alignOrigins();
        }
        break;
      case 'tap':
        this.tempo.tap(command.at === undefined ? t : command.at - this.wallOffsetMs, t);
        this.alignOrigins();
        break;
      case 'programmerFx':
        this.applyProgrammerFx(command.effects, command.instant, t);
        break;
    }
  }

  private find(cuelistId: string): CuelistRt | null {
    const rt = this.cuelistById.get(cuelistId);
    if (!rt) this.notice(`unknown cuelist ${cuelistId}`);
    return rt ?? null;
  }

  private cmdGo(cuelistId: string, t: number): void {
    const rt = this.find(cuelistId);
    if (!rt || rt.def.cues.length === 0) return;
    if (rt.paused) {
      // GO on a paused cuelist carries on with the frozen transition; it does not advance.
      this.resumeList(rt, t);
      return;
    }
    const idx = !rt.active || rt.releasing ? 0 : this.nextIndex(rt);
    if (idx < 0) return; // end of list without wrap: nothing to do
    this.fireCue(rt, idx, t, true, false);
  }

  private cmdBack(cuelistId: string, t: number): void {
    const rt = this.find(cuelistId);
    if (!rt || !rt.active || rt.releasing) return;
    let idx = rt.cueIndex - 1;
    if (idx < 0) {
      // Back on the first cue: the cuelist's own choice or the general default (SPEC §5.3).
      const mode = rt.def.backFromFirst;
      if (mode === 'release') {
        this.releaseList(rt, t, undefined);
        return;
      }
      if (mode !== 'last' && !rt.def.wrap) return;
      idx = rt.def.cues.length - 1;
    }
    this.fireCue(rt, idx, t, true, true);
  }

  private cmdPause(cuelistId: string, paused: boolean | undefined, t: number): void {
    const rt = this.find(cuelistId);
    if (!rt) return;
    const want = paused ?? !rt.paused;
    if (want === rt.paused) return;
    if (!want) {
      this.resumeList(rt, t);
      return;
    }
    // Only something that moves can be paused: a fade, a release or a waiting follow/wait.
    const fading = rt.releasing ? t < rt.releaseAt : !rt.completed && t < rt.completeAt;
    if (!rt.active || !(fading || (!rt.releasing && rt.triggerAt !== Infinity))) return;
    rt.paused = true;
    rt.pausedAt = t;
    this.stateDirty = true;
  }

  /** The time a cuelist's transitions are at: frozen at the pause while it is paused. */
  private timeOf(rt: CuelistRt): number {
    return rt.paused ? rt.pausedAt : this.frameT;
  }

  /**
   * End a pause at frame time `t`: every time the cuelist keeps (its fade groups, cue start and
   * completion, release, follow/wait trigger, effect fades) moves later by the paused span, so
   * the transition carries on exactly where it stopped.
   */
  private resumeList(rt: CuelistRt, t: number): void {
    if (!rt.paused) return;
    const dt = Math.max(0, t - rt.pausedAt);
    rt.paused = false;
    if (dt > 0) {
      for (let g = 1; g < rt.nextGroup; g++) {
        rt.gT0[g] = rt.gT0[g]! + dt;
        rt.gT1[g] = rt.gT1[g]! + dt;
      }
      rt.startMs += dt;
      rt.completeAt += dt;
      rt.triggerAt += dt; // Infinity stays Infinity
      rt.releaseStartMs += dt;
      rt.releaseAt += dt;
      for (const state of rt.fx.states) {
        if (!state.alive) continue;
        state.t0 += dt;
        state.t1 += dt;
      }
    }
    this.stateDirty = true;
    this.forceCompute = true;
  }

  private cmdJump(cuelistId: string, cueIndex: number, t: number): void {
    const rt = this.find(cuelistId);
    if (!rt) return;
    if (!Number.isInteger(cueIndex) || cueIndex < 0 || cueIndex >= rt.def.cues.length) {
      this.notice(`jump: cue index ${cueIndex} out of range for cuelist ${cuelistId}`);
      return;
    }
    this.fireCue(rt, cueIndex, t, true, false);
  }

  /** Index of the cue the next GO fires, or -1. */
  private nextIndex(rt: CuelistRt): number {
    const n = rt.def.cues.length;
    if (n === 0) return -1;
    if (!rt.active || rt.releasing) return 0;
    const next = rt.cueIndex + 1;
    if (next < n) return next;
    return rt.def.wrap ? 0 : -1;
  }

  // ====================================================================================
  // Cue transitions
  // ====================================================================================

  /**
   * Fill the scratch timing (selector start times and fade lengths, in ms, for a transition
   * starting at `t`) from a cue's timing or the "back time" override.
   */
  private resolveTiming(timing: ProgramTiming, back: boolean, t: number): void {
    const backTime = this.settings.backTimeSec;
    // One fade for everything: intensity up, intensity down and every other parameter start now
    // and take the same time, with no delays.
    const fadeMs = (back && backTime !== null ? backTime : timing.fadeSec) * 1000;
    for (let sel = 0; sel < this.selT0.length; sel++) {
      this.selT0[sel] = t;
      this.selFade[sel] = fadeMs;
    }
    this.curveKind =
      timing.curve === 'ease' ? KIND_EASE : timing.curve === 'snap' ? KIND_STEP : KIND_LINEAR;
    this.snapFraction = this.settings.snapAt;
  }

  /**
   * Allocate a transition group (see `CuelistRt`). Returns its id. Does not touch `gP`: while a
   * cue is being fired `gP` still holds the *old* progress values that slots are rebased from.
   */
  private newGroup(rt: CuelistRt, t0: number, t1: number, kind: number, drop: boolean): number {
    if (rt.nextGroup >= MAX_GROUPS) return MAX_GROUPS - 1; // cannot happen with the fixed key set
    const g = rt.nextGroup++;
    rt.gT0[g] = t0;
    rt.gT1[g] = t1;
    rt.gKind[g] = kind;
    rt.gDone[g] = 0;
    rt.gDrop[g] = drop ? 1 : 0;
    rt.busyGroups++;
    return g;
  }

  /**
   * Group for selector `sel` of the current timing scratch, with the static id
   * `base + sel * 2 + discrete` (`GROUP_MAIN` for a cue's transition, `GROUP_MARK` for a mark).
   * `cache` holds the ids already set up for the current fire/mark.
   */
  private groupFor(
    rt: CuelistRt,
    cache: Int8Array,
    sel: number,
    discrete: number,
    base: number,
  ): number {
    const key = sel * 2 + discrete;
    const cached = cache[key]!;
    if (cached !== 0) return cached;
    const t0 = this.selT0[sel]!;
    let kind = this.curveKind;
    let t1 = t0 + this.selFade[sel]!;
    if (discrete === 1) {
      kind = KIND_STEP;
      t1 = t0 + this.selFade[sel]! * this.snapFraction;
    } else if (kind === KIND_STEP) {
      t1 = t0;
    }
    const g = base + key;
    rt.gT0[g] = t0;
    rt.gT1[g] = t1;
    rt.gKind[g] = kind;
    rt.gDone[g] = 0;
    rt.gDrop[g] = 0;
    rt.busyGroups++;
    cache[key] = g;
    return g;
  }

  /** Forget every group (no slot may still refer to one): static ones become "done". */
  private resetGroups(rt: CuelistRt): void {
    const { gT0, gT1, gDone, gDrop } = rt;
    for (let g = 1; g < GROUP_DYNAMIC; g++) {
      gT0[g] = -Infinity;
      gT1[g] = -Infinity;
      gDone[g] = 1;
      gDrop[g] = 0;
    }
    rt.nextGroup = GROUP_DYNAMIC;
    rt.busyGroups = 0;
  }

  /** Progress of every group at time `t` (no bookkeeping). */
  private refreshP(rt: CuelistRt, t: number): void {
    const { gT0, gT1, gP, gKind } = rt;
    for (let g = 1; g < rt.nextGroup; g++) {
      const t1 = gT1[g]!;
      let p = 1;
      if (t < t1) {
        const t0 = gT0[g]!;
        if (gKind[g] === KIND_STEP || t <= t0) {
          p = 0;
        } else {
          p = (t - t0) / (t1 - t0);
          if (gKind[g] === KIND_EASE) p = p * p * (3 - 2 * p);
        }
      }
      gP[g] = p;
    }
  }

  /** Per-frame: progress of every group, and settle the groups that finished. */
  private advanceGroups(rt: CuelistRt): void {
    const t = rt.paused ? rt.pausedAt : this.frameT;
    this.refreshP(rt, t);
    for (let g = 1; g < rt.nextGroup; g++) {
      if (rt.gDone[g] === 0 && t >= rt.gT1[g]!) {
        rt.gDone[g] = 1;
        rt.busyGroups--;
        if (rt.gDrop[g] === 1) this.finishGroup(rt, g);
      }
    }
  }

  /** A group with `dropAtEnd` slots finished: settle its slots and drop the released ones. */
  private finishGroup(rt: CuelistRt, g: number): void {
    rt.gDrop[g] = 0;
    for (let i = rt.claimCount - 1; i >= 0; i--) {
      const l = rt.claimList[i]!;
      if (rt.grp[l] !== g) continue;
      rt.from[l] = rt.to[l]!;
      rt.grp[l] = 0;
      if (rt.dropAtEnd[l] === 1) {
        rt.dropAtEnd[l] = 0;
        this.removeClaim(rt, l);
      }
    }
  }

  /** Current value of a claimed local slot; call `refreshP(rt, t)` first. */
  private valueOf(rt: CuelistRt, l: number): number {
    const g = rt.grp[l]!;
    return g === 0 ? rt.from[l]! : rt.from[l]! + (rt.to[l]! - rt.from[l]!) * rt.gP[g]!;
  }

  private fireCue(rt: CuelistRt, idx: number, t: number, manual: boolean, isBack: boolean): void {
    const cue = rt.def.cues[idx]!;
    this.resumeList(rt, t);
    // A Back recedes the fill of the cue it leaves; the cue it lands on counts as reached.
    const leaving = isBack && rt.active && !rt.releasing && rt.cueIndex !== idx ? rt.cueIndex : -1;
    const leavingFrom = leaving >= 0 ? this.cueFill(rt, t) : 1;
    const restart = cue.restartEffects === true;
    if (!rt.active || rt.releasing || restart) this.setOrigin(rt, t);
    if (!rt.active) {
      rt.active = true;
      this.activeCount++;
      this.orderDirty = true;
    }
    rt.backing = isBack;
    rt.leavingIdx = leaving;
    rt.leavingFrom = leavingFrom;
    if (manual) {
      rt.seq = ++this.seqCounter;
      this.orderDirty = true;
    }
    rt.releasing = false;
    this.resolveTiming(cue.timing, isBack, t);
    this.syncCueEffects(rt, idx, t, false, restart);
    // Progress of the *old* groups at `t` (current values), then start over with fresh groups.
    this.refreshP(rt, t);
    this.keyGroup.fill(0);
    this.leftGroup.fill(0);
    this.leftoverEnd = -Infinity;

    const used = this.fireFast(rt, idx, t) ? this.fastUsed : this.fireGeneral(rt, idx);
    // Nominal end of the cue: the longest fade among the categories it actually sets.
    let complete = t;
    for (let sel = 0; sel < 7; sel++) {
      if ((used & (1 << sel)) !== 0) {
        const end = this.selT0[sel]! + this.selFade[sel]!;
        if (end > complete) complete = end;
      }
    }
    if (this.leftoverEnd > complete) complete = this.leftoverEnd;
    rt.markCount = 0;

    rt.cueIndex = idx;
    rt.startMs = t;
    rt.completeAt = complete;
    rt.completed = false;
    rt.triggerAt = Infinity;
    this.scheduleTrigger(rt);
    this.stateDirty = true;
    rt.startedBy = this.commandBy;
    rt.direct = this.commandDirect;
    this.emitCue('started', rt, cue.id, t, rt.startedBy);
  }

  /** How full (0..1) the running cue's fill is at `t`: its progress, or 1 once reached. */
  private cueFill(rt: CuelistRt, t: number): number {
    if (rt.backing || rt.completed) return 1;
    const span = rt.completeAt - rt.startMs;
    return span <= 0 ? 1 : clamp01((t - rt.startMs) / span);
  }

  /**
   * Rebase a cue that sets every slot of its cuelist onto a settled state, with array copies
   * and ranges instead of per-slot work: the old transition has finished (so every slot's new
   * start value is its old target, which is just a swap of `from` and `to`), the cue's values
   * are already in local order, and non-intensity slots have a static group per timing key.
   * Only intensity slots (whose fade direction depends on the values) and mark presets still in
   * flight need per-slot work. Returns false (nothing changed) when the preconditions fail.
   */
  private fireFast(rt: CuelistRt, idx: number, t: number): boolean {
    const toLocal = rt.cueToLocal[idx];
    const n = rt.localSlots.length;
    if (!this.fastRebase || !toLocal || rt.claimCount !== n) return false;
    const gT1 = rt.gT1;
    for (let g = GROUP_MAIN; g < GROUP_MARK; g++) if (gT1[g]! > t) return false;
    for (let g = GROUP_DYNAMIC; g < rt.nextGroup; g++) if (gT1[g]! > t) return false;

    // Mark presets may still be fading: their start value is the value they have right now.
    const { markList, markVal } = rt;
    for (let j = 0; j < rt.markCount; j++) markVal[j] = this.valueOf(rt, markList[j]!);

    const oldFrom = rt.from;
    rt.from = rt.to;
    rt.to = oldFrom;
    oldFrom.set(toLocal);
    const { from, to, grp, localMeta, keyStart } = rt;
    for (let j = 0; j < rt.markCount; j++) from[markList[j]!] = markVal[j]!;
    if (rt.hasDrops) {
      rt.dropAtEnd.fill(0);
      rt.hasDrops = false;
    }
    this.resetGroups(rt);

    const keyGroup = this.keyGroup;
    let used = 0;
    for (let l = 0, nInt = rt.intCount; l < nInt; l++) {
      const f = from[l]!;
      const v = to[l]!;
      const sel = v >= f ? 0 : 1;
      used |= 1 << sel;
      if (f === v) {
        grp[l] = 0;
        continue;
      }
      const discrete = localMeta[l]! & 1;
      let g = keyGroup[sel * 2 + discrete]!;
      if (g === 0) g = this.groupFor(rt, keyGroup, sel, discrete, GROUP_MAIN);
      grp[l] = g;
    }
    for (let key = KEY_FIRST; key < KEY_END; key++) {
      const start = keyStart[key]!;
      const end = keyStart[key + 1]!;
      if (start === end) continue;
      used |= 1 << (key >> 1);
      let changed = false;
      for (let l = start; l < end; l++) {
        if (from[l] !== to[l]) {
          changed = true;
          break;
        }
      }
      if (changed) {
        grp.fill(this.groupFor(rt, keyGroup, key >> 1, key & 1, GROUP_MAIN), start, end);
      } else {
        grp.fill(0, start, end);
      }
    }
    this.fastUsed = used;
    return true;
  }

  /** The general rebase: per cue slot, from what the cuelist (or the stack below) shows now. */
  private fireGeneral(rt: CuelistRt, idx: number): number {
    const cue = rt.def.cues[idx]!;
    this.resetGroups(rt);
    const { layer, isIntensity, category, keyGroup } = this;
    const { from: fromA, to: toA, grp, claim, dropAtEnd, stamp: stampA, gP } = rt;
    const local = rt.cueLocal[idx]!;
    const meta = rt.cueMeta[idx]!;
    const slots = cue.slots;
    const values = cue.values;
    // Without leftovers (every claimed slot is set by this cue) nothing needs to be stamped.
    const full = rt.cueFull[idx]!;
    const stamp = full ? 0 : ++rt.stampCounter;
    const htp = rt.htp;
    let used = 0; // selectors in use, one bit each
    rt.hasDrops = false; // cue slots clear their flag below, leftovers set it again

    for (let k = 0; k < slots.length; k++) {
      const l = local[k]!;
      const to = values[k]!;
      const m = meta[k]!;
      const intensity = m >= META_INTENSITY;
      let from: number;
      if (claim[l] === 1) {
        const g = grp[l]!;
        const f = fromA[l]!;
        from = g === 0 ? f : f + (toA[l]! - f) * gP[g]!;
      } else {
        // Not claimed: start from what the stack below shows (intensity HTP: from 0).
        from = intensity && htp ? 0 : layer[slots[k]!]!;
        claim[l] = 1;
        rt.claimPos[l] = rt.claimCount;
        rt.claimList[rt.claimCount++] = l;
      }
      if (!full) stampA[l] = stamp;
      dropAtEnd[l] = 0;
      const sel = intensity ? (to >= from ? 0 : 1) : 2 + ((m >> 1) & 7);
      used |= 1 << sel;
      if (from === to) {
        fromA[l] = to;
        toA[l] = to;
        grp[l] = 0;
        continue;
      }
      const discrete = m & 1;
      let g = keyGroup[sel * 2 + discrete]!;
      if (g === 0) g = this.groupFor(rt, keyGroup, sel, discrete, GROUP_MAIN);
      fromA[l] = from;
      toA[l] = to;
      grp[l] = g;
    }

    // Slots the cuelist holds but this cue does not set: release them or hold them as they are.
    // (Every cue slot is claimed now, so there are leftovers only if more are claimed than set.)
    for (let i = !full && rt.claimCount > slots.length ? rt.claimCount - 1 : -1; i >= 0; i--) {
      const l = rt.claimList[i]!;
      if (stampA[l] === stamp) continue;
      const g = grp[l]!;
      const current = g === 0 ? fromA[l]! : fromA[l]! + (toA[l]! - fromA[l]!) * gP[g]!;
      if (rt.releaseHold) {
        fromA[l] = current;
        toA[l] = current;
        grp[l] = 0;
        dropAtEnd[l] = 0;
        continue;
      }
      const s = rt.localSlots[l]!;
      let sel: number;
      let kind: number;
      if (isIntensity[s] === 1) {
        // Intensity fades to 0 with the fade-out timing, then the claim is dropped.
        sel = 1;
        kind = this.curveKind;
        toA[l] = 0;
      } else {
        // Anything else holds until the end of its fade, then the claim is dropped.
        sel = 2 + category[s]!;
        kind = KIND_STEP;
        toA[l] = current;
      }
      let lg = this.leftGroup[sel]!;
      if (lg === 0) {
        const t0 = this.selT0[sel]!;
        const end = t0 + this.selFade[sel]!;
        lg = this.newGroup(rt, t0, kind === KIND_STEP ? (sel === 1 ? t0 : end) : end, kind, true);
        this.leftGroup[sel] = lg;
        if (end > this.leftoverEnd) this.leftoverEnd = end;
      }
      fromA[l] = current;
      grp[l] = lg;
      dropAtEnd[l] = 1;
      rt.hasDrops = true;
    }
    return used;
  }

  /** Schedule the next cue's follow/wait trigger relative to the current cue. */
  private scheduleTrigger(rt: CuelistRt): void {
    rt.triggerAt = Infinity;
    const cue = rt.def.cues[rt.cueIndex];
    if (!cue) return;
    if (cue.link && this.linkActive(rt, rt.cueIndex)) return; // the link fires at completion
    const next = this.nextIndex(rt);
    if (next < 0) return;
    const trigger = rt.def.cues[next]!.trigger;
    if (trigger.kind === 'follow') rt.triggerAt = rt.completeAt + trigger.waitSec * 1000;
    else if (trigger.kind === 'wait') rt.triggerAt = rt.startMs + trigger.waitSec * 1000;
  }

  private linkActive(rt: CuelistRt, idx: number): boolean {
    const link = rt.def.cues[idx]!.link;
    if (!link) return false;
    if (link.cueIndex < 0 || link.cueIndex >= rt.def.cues.length) return false;
    return link.loopCount === null || rt.linkTaken[idx]! < link.loopCount;
  }

  /** Completions, follow/wait triggers and links for all active cuelists up to time `t`. */
  private processEvents(): void {
    const t = this.frameT;
    let reporting = false;
    for (let ci = 0; ci < this.cuelists.length; ci++) {
      const rt = this.cuelists[ci]!;
      if (!rt.active || rt.paused) continue;
      for (let chain = 0; chain < MAX_CHAIN; chain++) {
        if (rt.releasing) {
          if (t >= rt.releaseAt) this.finishRelease(rt);
          break;
        }
        const completeAt = rt.completed ? Infinity : rt.completeAt;
        if (rt.triggerAt <= t && rt.triggerAt < completeAt) {
          const next = this.nextIndex(rt);
          const at = rt.triggerAt;
          rt.triggerAt = Infinity;
          if (next >= 0) this.fireCue(rt, next, at, false, false);
        } else if (completeAt <= t) {
          this.completeCue(rt, completeAt); // a tie with a follow trigger completes first
        } else {
          break;
        }
      }
      if (rt.active && (rt.releasing || !rt.completed || rt.triggerAt !== Infinity)) {
        reporting = true;
      }
    }
    this.reporting = reporting;
  }

  private completeCue(rt: CuelistRt, at: number): void {
    rt.completed = true;
    this.stateDirty = true;
    const idx = rt.cueIndex;
    const cue = rt.def.cues[idx]!;
    this.emitCue('completed', rt, cue.id, at, rt.startedBy);

    let target = -1;
    if (cue.link && cue.link.cueIndex >= 0 && cue.link.cueIndex < rt.def.cues.length) {
      if (cue.link.loopCount === null || rt.linkTaken[idx]! < cue.link.loopCount) {
        rt.linkTaken[idx]!++;
        target = cue.link.cueIndex;
      } else {
        rt.linkTaken[idx] = 0; // loops exhausted: continue normally; a later pass loops again
      }
    }
    const next = target >= 0 ? target : this.nextIndex(rt);
    rt.lastMarked = 0;
    if (next >= 0 && rt.def.cues[next]!.markEnabled) this.markAhead(rt, next, at);
    if (target >= 0) this.fireCue(rt, target, at, false, false);
  }

  /**
   * Mark / move-in-black (SPEC §5.3): a fixture that is dark in this cuelist and whose next cue
   * sets non-intensity values gets those values preset now, using the next cue's per-category
   * fade (no delay). "Dark" = every intensity slot the cuelist claims for the fixture is 0; the
   * fixture must be one the cuelist controls: it claims an intensity slot of it, or the next cue
   * sets one (so a color-only cuelist never moves fixtures it does not light).
   */
  private markAhead(rt: CuelistRt, nextIdx: number, t: number): void {
    const cue = rt.def.cues[nextIdx]!;
    const cueSlots = cue.slots;
    const toLocal = rt.cueToLocal[nextIdx] ?? null; // full cue: every local slot is set
    this.resolveTiming(cue.timing, false, t);
    for (let c = 0; c < 5; c++) this.selT0[2 + c] = t; // no delay for a preset
    this.refreshP(rt, t);
    const markGroups = this.leftGroup; // scratch, free between cue fires
    markGroups.fill(0);
    let marked = 0;
    const layer = this.layer;
    const { localSlots, localMeta, claim, fixStart, fixIntEnd, fixLocals, markList } = rt;
    const listed = fixIntEnd.length;
    for (let f = 0; f < listed; f++) {
      const end = fixStart[f + 1]!;
      const intEnd = fixIntEnd[f]!;
      let dark = true;
      let controlled = false;
      for (let j = fixStart[f]!; j < intEnd; j++) {
        const l = fixLocals[j]!;
        if (claim[l] === 1) {
          controlled = true;
          if (this.valueOf(rt, l) > EPS) {
            dark = false;
            break;
          }
        } else if (!controlled && (toLocal !== null || lowerBound(cueSlots, localSlots[l]!) >= 0)) {
          controlled = true;
        }
      }
      if (!dark || !controlled) continue;
      let any = false;
      for (let j = intEnd; j < end; j++) {
        const l = fixLocals[j]!;
        let to: number;
        if (toLocal !== null) {
          to = toLocal[l]!;
        } else {
          const k = lowerBound(cueSlots, localSlots[l]!);
          if (k < 0) continue;
          to = cue.values[k]!;
        }
        const claimed = claim[l] === 1;
        const from = claimed ? this.valueOf(rt, l) : layer[localSlots[l]!]!;
        if (claimed && Math.abs(from - to) <= EPS && rt.dropAtEnd[l] === 0) continue;
        if (!claimed) this.addClaim(rt, l);
        rt.dropAtEnd[l] = 0;
        any = true;
        if (from === to) {
          rt.from[l] = to;
          rt.to[l] = to;
          rt.grp[l] = 0;
          continue;
        }
        const m = localMeta[l]!;
        const g = this.groupFor(rt, markGroups, 2 + ((m >> 1) & 7), m & 1, GROUP_MARK);
        rt.from[l] = from;
        rt.to[l] = to;
        rt.grp[l] = g;
        markList[rt.markCount++] = l;
      }
      if (any) marked++;
    }
    rt.lastMarked = marked;
    if (marked > 0) this.stateDirty = true;
  }

  private releaseList(rt: CuelistRt, t: number, timeSec: number | undefined): void {
    if (!rt.active || rt.releasing) return;
    this.resumeList(rt, t);
    const sec = Math.max(0, timeSec ?? rt.def.releaseTimeSec);
    rt.releaseCueId = rt.def.cues[rt.cueIndex]?.id ?? null;
    rt.releasedBy = this.commandBy;
    rt.releaseFrom = this.cueFill(rt, t);
    rt.backing = false;
    rt.leavingIdx = -1;
    const end = t + sec * 1000;
    this.refreshP(rt, t);
    let group = 0;
    for (let i = rt.claimCount - 1; i >= 0; i--) {
      const l = rt.claimList[i]!;
      const s = rt.localSlots[l]!;
      if (this.isIntensity[s] !== 1) continue; // non-intensity is held until the list ends
      if (group === 0) group = this.newGroup(rt, t, end, KIND_LINEAR, true);
      rt.from[l] = this.valueOf(rt, l);
      rt.to[l] = 0;
      rt.grp[l] = group;
      rt.dropAtEnd[l] = 1;
      rt.hasDrops = true;
    }
    rt.fx.stopAll(t, sec * 1000); // effects fade out with the release
    rt.releasing = true;
    rt.releaseStartMs = t;
    rt.releaseAt = end;
    rt.triggerAt = Infinity;
    rt.completed = true;
    this.stateDirty = true;
    if (sec === 0) this.finishRelease(rt);
  }

  private finishRelease(rt: CuelistRt): void {
    const cueId = rt.releaseCueId;
    const at = rt.releaseAt;
    this.deactivate(rt);
    this.stateDirty = true;
    if (cueId !== null) this.emitCue('released', rt, cueId, at, rt.releasedBy);
  }

  /** Drop every claim and leave the cuelist idle. */
  private deactivate(rt: CuelistRt): void {
    for (let i = 0; i < rt.claimCount; i++) {
      const l = rt.claimList[i]!;
      rt.claim[l] = 0;
      rt.grp[l] = 0;
      rt.dropAtEnd[l] = 0;
    }
    rt.claimCount = 0;
    rt.markCount = 0;
    rt.hasDrops = false;
    rt.fx.killAll();
    this.resetGroups(rt);
    rt.linkTaken.fill(0);
    if (rt.active) {
      rt.active = false;
      this.activeCount--;
      this.orderDirty = true;
    }
    rt.releasing = false;
    rt.paused = false;
    rt.backing = false;
    rt.leavingIdx = -1;
    rt.cueIndex = -1;
    rt.originMs = Number.NaN;
    rt.completed = true;
    rt.triggerAt = Infinity;
  }

  /** Activate a (cleared) cuelist directly on a cue with no fade (restart / reload). */
  private snapActivate(rt: CuelistRt, idx: number, t: number): void {
    const cue = rt.def.cues[idx]!;
    const local = rt.cueLocal[idx]!;
    if (Number.isNaN(rt.originMs)) this.setOrigin(rt, t);
    rt.active = true;
    this.activeCount++;
    this.orderDirty = true;
    rt.releasing = false;
    const toLocal = rt.cueToLocal[idx];
    if (toLocal && rt.claimCount === 0) {
      // A cue that sets every slot of a cuelist with no claims: settle them all in bulk.
      const n = toLocal.length;
      rt.from.set(toLocal);
      rt.to.set(toLocal);
      rt.grp.fill(0);
      rt.claim.fill(1);
      rt.dropAtEnd.fill(0);
      const ids = identity(n);
      rt.claimList.set(ids);
      rt.claimPos.set(ids);
      rt.claimCount = n;
    } else {
      for (let k = 0; k < cue.slots.length; k++) {
        const l = local[k]!;
        if (rt.claim[l] === 0) this.addClaim(rt, l);
        rt.from[l] = rt.to[l] = cue.values[k]!;
        rt.grp[l] = 0;
        rt.dropAtEnd[l] = 0;
      }
    }
    rt.cueIndex = idx;
    rt.startMs = t;
    rt.completeAt = t;
    rt.completed = true;
    this.syncCueEffects(rt, idx, t, true);
    this.scheduleTrigger(rt);
    this.stateDirty = true;
  }

  // ====================================================================================
  // Effects
  // ====================================================================================

  /**
   * Make the effects of cue `idx` the running effects of the cuelist. Effects whose id is already
   * running continue (no phase reset); new ones start and fade in; running ones the cue does not
   * list fade out. Fade times: the effect's own `fadeInSec`/`fadeOutSec` when set (> 0), else the
   * cue's intensity fade-in / fade-out (so with `resolveTiming` in place a cue with a 3 s fade
   * brings its effects in over 3 s too; delays are not applied). `snap` (reload/restart):
   * everything is at full level at once and unlisted effects stop at once.
   */
  private syncCueEffects(
    rt: CuelistRt,
    idx: number,
    t: number,
    snap: boolean,
    restart = false,
  ): void {
    const fx = rt.fx;
    if (fx.states.length === 0) return;
    const effects = rt.def.cues[idx]!.effects;
    const indexes = rt.cueFx[idx]!;
    const cueIn = this.selFade[0]!;
    const cueOut = this.selFade[1]!;
    const beats = this.tempo.beats;
    // Synced to the cuelist, or restarted by this cue: the effects count from the origin.
    const anchored = restart || rt.def.effectSync === 'cuelist';
    const anchorMs = anchored ? rt.originMs : Number.NaN;
    fx.beginSync();
    for (let j = 0; j < effects.length; j++) {
      const def = effects[j]!;
      const state = fx.states[indexes[j]!]!;
      const fadeIn = def.fadeInSec > 0 ? def.fadeInSec * 1000 : cueIn;
      fx.begin(state, def, t, fadeIn, snap, beats, anchorMs, rt.originBeat);
      let outside = rt.fxOutside.get(def);
      if (outside === undefined) {
        const list: number[] = [];
        for (let k = 0; k < def.slots.length; k++) {
          if (rt.localOf[def.slots[k]!]! < 0) list.push(def.slots[k]!);
        }
        outside = Int32Array.from(list);
        rt.fxOutside.set(def, outside);
      }
      state.outside = outside;
    }
    fx.endSync(t, (state) => {
      if (snap) return 0;
      const own = state.def?.fadeOutSec ?? 0;
      return own > 0 ? own * 1000 : cueOut;
    });
    this.forceCompute = true;
  }

  private setOrigin(rt: CuelistRt, t: number): void {
    rt.originMs = t;
    rt.originBeat = this.tempo.beats;
  }

  /**
   * A tap or a set beat position moved the shared beat: put every anchored beat origin on a whole
   * beat, so synced tempo effects land on the new downbeat.
   */
  private alignOrigins(): void {
    for (let i = 0; i < this.cuelists.length; i++) {
      const rt = this.cuelists[i]!;
      rt.originBeat = Math.round(rt.originBeat);
      for (const state of rt.fx.states) state.beat0 = Math.round(state.beat0);
    }
  }

  /** Per frame: advance fade levels of every effect set; note whether anything is alive. */
  private advanceEffects(t: number): void {
    let alive = false;
    let died = 0;
    for (let i = 0; i < this.cuelists.length; i++) {
      const fx = this.cuelists[i]!.fx;
      if (fx.aliveCount === 0) continue;
      const rt = this.cuelists[i]!;
      died += fx.advance(rt.paused ? rt.pausedAt : t);
      if (fx.aliveCount > 0) alive = true;
    }
    if (this.pfx.aliveCount > 0) {
      died += this.pfx.advance(t);
      if (this.pfx.aliveCount > 0) alive = true;
    }
    // The frame an effect finishes fading out must still compute (its level reached 0).
    if (died > 0) this.forceCompute = true;
    this.fxAlive = alive;
  }

  private applyProgrammerFx(effects: ProgramEffect[], instant: boolean, t: number): void {
    for (const effect of effects) validateEffect(effect, this.slotCount, 'programmer');
    const pfx = this.pfx;
    const beats = this.tempo.beats;
    pfx.beginSync();
    for (const def of effects) {
      const state = pfx.get(def.id);
      if (state) pfx.begin(state, def, t, def.fadeInSec * 1000, instant, beats);
    }
    pfx.endSync(t, (state) => (state.def?.fadeOutSec ?? 0) * 1000);
    this.forceCompute = true;
  }

  private addClaim(rt: CuelistRt, l: number): void {
    rt.claim[l] = 1;
    rt.claimPos[l] = rt.claimCount;
    rt.claimList[rt.claimCount++] = l;
  }

  private removeClaim(rt: CuelistRt, l: number): void {
    const pos = rt.claimPos[l]!;
    const last = rt.claimList[--rt.claimCount]!;
    rt.claimList[pos] = last;
    rt.claimPos[last] = pos;
    rt.claim[l] = 0;
  }

  private rebuildOrder(): void {
    // Insertion sort by (priority, seq) ascending over active cuelists; no allocation.
    let n = 0;
    for (let ci = 0; ci < this.cuelists.length; ci++) {
      const rt = this.cuelists[ci]!;
      if (!rt.active) continue;
      let j = n++;
      while (j > 0) {
        const prev = this.cuelists[this.order[j - 1]!]!;
        if (
          prev.def.priority < rt.def.priority ||
          (prev.def.priority === rt.def.priority && prev.seq <= rt.seq)
        ) {
          break;
        }
        this.order[j] = this.order[j - 1]!;
        j--;
      }
      this.order[j] = ci;
    }
    this.orderCount = n;
    this.orderDirty = false;
  }

  // ====================================================================================
  // Programmer & parked
  // ====================================================================================

  private applyProgrammer(values: SlotValues, fadeSec: number, t: number): void {
    const end = t + Math.max(0, fadeSec) * 1000;
    for (let k = 0; k < values.slots.length; k++) {
      const s = values.slots[k]!;
      const v = values.values[k]!;
      if (s < 0 || s >= this.slotCount) continue;
      if (this.pClaim[s] === 1 && this.pBusy[s] === 1) this.evalProgrammer(s, t);
      if (this.pClaim[s] === 0) {
        this.pClaim[s] = 1;
        this.pPos[s] = this.pCount;
        this.pList[this.pCount++] = s;
        this.pCurVal[s] = v;
        this.pCurMix[s] = 0;
      }
      this.pFromVal[s] = this.pCurVal[s]!;
      this.pFromMix[s] = this.pCurMix[s]!;
      this.pToVal[s] = v;
      this.pToMix[s] = 1;
      this.startProgrammerFade(s, t, end);
    }
  }

  private applyClearProgrammer(fadeSec: number, t: number): void {
    const end = t + Math.max(0, fadeSec) * 1000;
    for (let i = this.pCount - 1; i >= 0; i--) {
      const s = this.pList[i]!;
      if (this.pBusy[s] === 1) this.evalProgrammer(s, t);
      if (this.pClaim[s] === 0) continue;
      this.pFromVal[s] = this.pToVal[s] = this.pCurVal[s]!;
      this.pFromMix[s] = this.pCurMix[s]!;
      this.pToMix[s] = 0;
      this.startProgrammerFade(s, t, end);
    }
  }

  private startProgrammerFade(s: number, t0: number, t1: number): void {
    this.pT0[s] = t0;
    this.pT1[s] = t1;
    if (this.pBusy[s] === 0) {
      this.pBusy[s] = 1;
      this.pBusyCount++;
    }
    this.evalProgrammer(s, t0); // settles immediately when the fade is 0
  }

  /** Current programmer value/mix of slot `s` (settles; removes the claim when mix hits 0). */
  private evalProgrammer(s: number, t: number): void {
    const t1 = this.pT1[s]!;
    if (t >= t1) {
      this.pCurVal[s] = this.pToVal[s]!;
      this.pCurMix[s] = this.pToMix[s]!;
      this.pBusy[s] = 0;
      this.pBusyCount--;
      if (this.pCurMix[s] === 0) this.removeProgrammer(s);
      return;
    }
    if (this.isSnap[s] === 1) {
      this.pCurVal[s] = this.pFromVal[s]!;
      this.pCurMix[s] = this.pFromMix[s]!;
      return;
    }
    const t0 = this.pT0[s]!;
    const p = t > t0 ? (t - t0) / (t1 - t0) : 0;
    this.pCurVal[s] = this.pFromVal[s]! + (this.pToVal[s]! - this.pFromVal[s]!) * p;
    this.pCurMix[s] = this.pFromMix[s]! + (this.pToMix[s]! - this.pFromMix[s]!) * p;
  }

  private removeProgrammer(s: number): void {
    const pos = this.pPos[s]!;
    const last = this.pList[--this.pCount]!;
    this.pList[pos] = last;
    this.pPos[last] = pos;
    this.pClaim[s] = 0;
  }

  private applyParked(values: SlotValues): void {
    for (let i = 0; i < this.kCount; i++) this.kClaim[this.kList[i]!] = 0;
    this.kCount = 0;
    for (let k = 0; k < values.slots.length; k++) {
      const s = values.slots[k]!;
      if (s < 0 || s >= this.slotCount) continue;
      if (this.kClaim[s] === 0) {
        this.kClaim[s] = 1;
        this.kList[this.kCount++] = s;
      }
      this.kVal[s] = values.values[k]!;
    }
  }

  // ====================================================================================
  // Program loading and remapping
  // ====================================================================================

  /**
   * Install a prepared program at the start of a frame: carry the programmer, parked values and
   * active cuelists over from the previous program by key/id and swap the arrays in. All the
   * allocation and per-slot table building already happened in `prepareProgram`.
   */
  private applyProgram(prepared: PreparedProgram, t: number): void {
    const program = prepared.program;
    this.base.fill(0);
    const oldKeys = this.slotKeys;
    const oldCuelists = this.cuelists;
    const oldProgrammer = this.snapshotProgrammer(t);
    const oldParked = this.snapshotParked();

    const n = prepared.slotKeys.length;
    this.program = program;
    this.programRevision++;
    this.programVersion = program.version;
    this.slotCount = n;
    this.settings = { ...program.settings };
    this.slotKeys = prepared.slotKeys;
    this.defaults = prepared.defaults;
    this.isIntensity = prepared.isIntensity;
    this.isSnap = prepared.isSnap;
    this.category = prepared.category;
    this.slotMeta = prepared.slotMeta;
    this.invert = prepared.invert;
    this.offset = prepared.offset;
    this.curve = prepared.curve;
    this.scaledBy = prepared.scaledBy;
    this.outIndex = prepared.outIndex;
    this.outBytes = prepared.outBytes;
    this.fixtureOf = prepared.fixtureOf;
    this.intensityList = prepared.intensityList;
    this.scaledList = prepared.scaledList;
    this.transformList = prepared.transformList;
    this.outList = prepared.outList;
    this.fixStart = prepared.fixStart;
    this.fixSlots = prepared.fixSlots;
    this.fixIntEnd = prepared.fixIntEnd;
    if (prepared.skipped > 0) {
      this.notice(
        `${prepared.skipped} slot(s) address a universe/channel outside the engine and are not output`,
      );
    }

    this.layer = prepared.layer;
    this.cur = prepared.cur;
    this.mergePrio = prepared.mergePrio;
    this.fxVal = prepared.fxVal;
    this.fxStamp = prepared.fxStamp;
    this.fxList = prepared.fxList;
    this.fxStampNow = 0;
    this.published = this.createSlotBuffer(n, program.version);

    // Programmer and parked: fresh arrays at the new size, then remapped by slot key.
    this.pClaim = prepared.pClaim;
    this.pCurVal = prepared.pCurVal;
    this.pCurMix = prepared.pCurMix;
    this.pFromVal = prepared.pFromVal;
    this.pToVal = prepared.pToVal;
    this.pFromMix = prepared.pFromMix;
    this.pToMix = prepared.pToMix;
    this.pT0 = prepared.pT0;
    this.pT1 = prepared.pT1;
    this.pBusy = prepared.pBusy;
    this.pPos = prepared.pPos;
    this.pList = prepared.pList;
    this.pCount = 0;
    this.pBusyCount = 0;
    this.kClaim = prepared.kClaim;
    this.kVal = prepared.kVal;
    this.kList = prepared.kList;
    this.kCount = 0;
    const keys = prepared.slotKeys;
    let keyToIndex: Map<string, number> | null = null;
    // Slot index of `key` in the new program; `hint` is its index in the old one (usually equal).
    const resolve = (key: string, hint: number): number => {
      if (keys[hint] === key) return hint;
      if (keyToIndex === null) {
        keyToIndex = new Map();
        for (let s = 0; s < n; s++) keyToIndex.set(keys[s]!, s);
      }
      return keyToIndex.get(key) ?? -1;
    };
    for (const entry of oldProgrammer) {
      const s = resolve(entry.key, entry.slot);
      if (s < 0) continue;
      this.pClaim[s] = 1;
      this.pPos[s] = this.pCount;
      this.pList[this.pCount++] = s;
      this.pCurVal[s] = entry.value;
      this.pCurMix[s] = entry.mix;
    }
    for (const entry of oldParked) {
      const s = resolve(entry.key, entry.slot);
      if (s < 0) continue;
      this.kClaim[s] = 1;
      this.kVal[s] = entry.value;
      this.kList[this.kCount++] = s;
    }
    // Programmer effects keep their running state (phase, fade); their slots are remapped by key.
    for (const state of this.pfx.states) {
      if (state.def === null) continue;
      state.def = remapEffect(state.def, (slot) => {
        const key = oldKeys[slot];
        return key === undefined ? -1 : resolve(key, slot);
      });
    }

    // Cuelists: the prepared runtimes carry state by cuelist id / cue id / slot key.
    const previousById = new Map<string, CuelistRt>();
    for (const rt of oldCuelists) previousById.set(rt.def.id, rt);
    this.cuelists = prepared.cuelists;
    this.cuelistById = new Map();
    this.order = new Int32Array(program.cuelists.length);
    this.orderCount = 0;
    this.activeCount = 0;
    this.orderDirty = true;
    prepared.cuelists.forEach((rt) => {
      const def = rt.def;
      this.cuelistById.set(def.id, rt);
      const old = previousById.get(def.id);
      if (!old) return;
      rt.master = old.master;
      if (!old.active || old.releasing || def.cues.length === 0) return;
      // Effects keep their phase and fade state by effect id (continued in `snapActivate`).
      rt.fx.carryFrom(old.fx);
      rt.originMs = old.originMs;
      rt.originBeat = old.originBeat;
      // Back to the shared beat: forget where the cuelist's effects were counted from.
      if (old.def.effectSync === 'cuelist' && def.effectSync !== 'cuelist') {
        for (const state of rt.fx.states) state.beat0 = 0;
      }
      let idx = def.cues.findIndex((c) => c.id === old.def.cues[old.cueIndex]?.id);
      if (idx < 0) {
        idx = Math.min(old.cueIndex, def.cues.length - 1);
        this.notice(
          `cuelist ${def.id}: active cue ${old.def.cues[old.cueIndex]?.id ?? old.cueIndex} was removed; staying at cue index ${idx}`,
        );
      }
      rt.seq = old.seq;
      this.snapActivate(rt, idx, t);
      if (rt.releaseHold) {
        this.refreshP(old, t);
        // 'hold' keeps what the old cuelist held, even slots the (new) cue does not set.
        for (let i = 0; i < old.claimCount; i++) {
          const ol = old.claimList[i]!;
          const oldSlot = old.localSlots[ol]!;
          const s = resolve(oldKeys[oldSlot]!, oldSlot);
          if (s < 0) continue;
          const l = rt.localOf[s]!;
          if (l < 0 || rt.claim[l] === 1) continue;
          this.addClaim(rt, l);
          rt.from[l] = rt.to[l] = this.valueOf(old, ol);
        }
      }
    });
    for (const rt of this.cuelists) this.seqCounter = Math.max(this.seqCounter, rt.seq);
    this.stateDirty = true;
    this.forceCompute = true;
  }

  private snapshotProgrammer(
    t: number,
  ): { key: string; slot: number; value: number; mix: number }[] {
    const out: { key: string; slot: number; value: number; mix: number }[] = [];
    for (let i = 0; i < this.pCount; i++) {
      const s = this.pList[i]!;
      if (this.pBusy[s] === 1) this.evalProgrammer(s, t);
      if (this.pClaim[s] === 0) continue;
      out.push({ key: this.slotKeys[s]!, slot: s, value: this.pCurVal[s]!, mix: this.pCurMix[s]! });
    }
    return out;
  }

  private snapshotParked(): { key: string; slot: number; value: number }[] {
    const out: { key: string; slot: number; value: number }[] = [];
    for (let i = 0; i < this.kCount; i++) {
      const s = this.kList[i]!;
      out.push({ key: this.slotKeys[s]!, slot: s, value: this.kVal[s]! });
    }
    return out;
  }

  // ====================================================================================
  // Reporting
  // ====================================================================================

  private stateOf(rt: CuelistRt, t: number): CuelistRuntimeState {
    const cues = rt.def.cues;
    const live = rt.active && !rt.releasing;
    if (rt.paused) t = rt.pausedAt;
    let progress = 1;
    let leavingCueIndex = -1;
    let leavingFrom = 1;
    if (rt.releasing) {
      const span = rt.releaseAt - rt.releaseStartMs;
      progress = span <= 0 ? 1 : clamp01((t - rt.releaseStartMs) / span);
      leavingCueIndex = rt.cueIndex;
      leavingFrom = rt.releaseFrom;
    } else if (rt.active && !rt.completed) {
      const span = rt.completeAt - rt.startMs;
      progress = span <= 0 ? 1 : clamp01((t - rt.startMs) / span);
      if (rt.backing && rt.leavingIdx >= 0) {
        leavingCueIndex = rt.leavingIdx;
        leavingFrom = rt.leavingFrom;
      }
    }
    return {
      cuelistId: rt.def.id,
      activeCueIndex: live ? rt.cueIndex : -1,
      activeCueId: live ? (cues[rt.cueIndex]?.id ?? null) : null,
      nextCueIndex: this.nextIndex(rt),
      progress,
      pendingTriggerSec:
        live && rt.triggerAt !== Infinity ? Math.max(0, (rt.triggerAt - t) / 1000) : null,
      master: rt.master,
      releasing: rt.releasing,
      paused: rt.paused,
      leavingCueIndex,
      leavingCueId: leavingCueIndex >= 0 ? (cues[leavingCueIndex]?.id ?? null) : null,
      leavingFrom,
    };
  }

  private maybeReport(): void {
    const t = this.frameT;
    const tempo = this.tempo;
    if (!this.onPlayback) {
      this.stateDirty = false;
      tempo.changed = false;
      return;
    }
    if (
      this.stateDirty ||
      tempo.changed ||
      ((this.reporting || this.fxAlive) && t - this.lastReportAt >= REPORT_INTERVAL_MS)
    ) {
      this.stateDirty = false;
      tempo.changed = false;
      this.lastReportAt = t;
      this.onPlayback(this.getStates(t), this.programVersion, this.getTempo());
    }
  }

  private emitCue(
    kind: CueEvent['kind'],
    rt: CuelistRt,
    cueId: string,
    at: number,
    by: ActorSummary | null,
  ): void {
    this.onCueEvent?.({
      kind,
      cuelistId: rt.def.id,
      cueId,
      at: this.wallOffsetMs + at,
      by,
      direct: rt.direct,
    });
  }

  private notice(message: string): void {
    this.onNotice?.(message);
  }
}

/** Index of `x` in the ascending array `sorted`, or -1. */
function lowerBound(sorted: Int32Array, x: number): number {
  let lo = 0;
  // Ascending unique non-negative integers: `sorted[i] >= i`, so `x` sits at index <= x.
  let hi = Math.min(sorted.length - 1, x);
  if (hi >= 0 && sorted[hi] === x) return hi; // dense cues: the index is the slot

  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = sorted[mid]!;
    if (v === x) return mid;
    if (v < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

let identityCache = new Int32Array(0);
/** `[0, 1, ..., n - 1]` (a shared, read-only view). */
function identity(n: number): Int32Array {
  if (identityCache.length < n) {
    identityCache = new Int32Array(n);
    for (let i = 0; i < n; i++) identityCache[i] = i;
  }
  return identityCache.subarray(0, n);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Throws a `RangeError`/`TypeError` when a program cannot be run safely. */
export function validateProgram(program: PlaybackProgram): void {
  const n = program.slots.length;
  program.slots.forEach((slot, s) => {
    if (slot.scaledBy >= n || slot.scaledBy < -1) {
      throw new RangeError(`slot ${s} (${slot.key}): scaledBy ${slot.scaledBy} out of range`);
    }
    if (slot.resolution !== 8 && slot.resolution !== 16 && slot.resolution !== 24) {
      throw new RangeError(
        `slot ${s} (${slot.key}): invalid resolution ${String(slot.resolution)}`,
      );
    }
  });
  const ids = new Set<string>();
  for (const list of program.cuelists) {
    if (ids.has(list.id)) throw new RangeError(`duplicate cuelist id ${list.id}`);
    ids.add(list.id);
    for (const cue of list.cues) {
      if (cue.slots.length !== cue.values.length) {
        throw new RangeError(`cuelist ${list.id} cue ${cue.id}: slots and values differ in length`);
      }
      for (let k = 0; k < cue.slots.length; k++) {
        const s = cue.slots[k]!;
        if (s < 0 || s >= n) {
          throw new RangeError(`cuelist ${list.id} cue ${cue.id}: slot index ${s} out of range`);
        }
      }
      const effectIds = new Set<string>();
      for (const effect of cue.effects) {
        validateEffect(effect, n, `cuelist ${list.id} cue ${cue.id}`);
        if (effectIds.has(effect.id)) {
          throw new RangeError(
            `cuelist ${list.id} cue ${cue.id}: duplicate effect id ${effect.id}`,
          );
        }
        effectIds.add(effect.id);
      }
    }
  }
}
