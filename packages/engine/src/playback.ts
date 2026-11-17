import type {
  CuelistRuntimeState,
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramTiming,
  SlotValues,
} from '@beacon/core';
import { CHANNELS_PER_UNIVERSE } from './shared.js';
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
 *   -> encode (to `base`); the pipeline's `testLayer` stage then overlays raw DMX test values.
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
 * Starting a cue rebases every claimed slot onto fresh groups (`from` = its current value).
 */

/** Slot values reported to listeners are only recomputed this often while animating. */
export const REPORT_INTERVAL_MS = 100;

const NO_PRIORITY = -2147483648;
/** Transition groups per cuelist (slots that share timing share a group). Ids fit an Int8. */
const MAX_GROUPS = 64;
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
const CATEGORY_NAMES = ['Intensity', 'Position', 'Color', 'Beam', 'Control'] as const;

export interface PlaybackOptions {
  /** Cuelist states: on every transition and at most every 100 ms while animating. */
  onPlayback?: (states: CuelistRuntimeState[], programVersion: number) => void;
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
}

/** Cuelist state used to resume after a worker restart (see `EngineState`). */
export interface RestoredCuelist {
  cuelistId: string;
  cueId: string | null;
  cueIndex: number;
}

type Command =
  | { kind: 'load'; program: PlaybackProgram }
  | { kind: 'go'; cuelistId: string }
  | { kind: 'back'; cuelistId: string }
  | { kind: 'jump'; cuelistId: string; cueIndex: number }
  | { kind: 'release'; cuelistId: string; timeSec: number | undefined }
  | { kind: 'releaseAll'; timeSec: number | undefined }
  | { kind: 'master'; cuelistId: string; level: number }
  | { kind: 'programmer'; values: SlotValues; fadeSec: number }
  | { kind: 'clearProgrammer'; fadeSec: number }
  | { kind: 'parked'; values: SlotValues }
  | { kind: 'restore'; cuelist: RestoredCuelist };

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

  /** Settled value (valid when `grp` is 0). */
  readonly value: Float32Array;
  readonly from: Float32Array;
  readonly to: Float32Array;
  /** Transition group per local slot; 0 = settled at `value`. */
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
  nextGroup = 1;
  /** Groups that have not reached their end yet (the cuelist is animating while > 0). */
  busyGroups = 0;

  readonly linkTaken: Int32Array;

  master: number;
  active = false;
  releasing = false;
  /** Activation order for LTP at equal priority (higher = more recent). */
  seq = 0;
  cueIndex = -1;
  startMs = 0;
  completeAt = 0;
  completed = true;
  /** When the next automatic cue fires (Infinity = none). */
  triggerAt = Infinity;
  releaseStartMs = 0;
  releaseAt = 0;
  releaseCueId: string | null = null;
  /** Fixtures that received a mark (move-in-black) at the last cue completion. */
  lastMarked = 0;

  constructor(def: ProgramCuelist, index: number, slotCount: number) {
    this.def = def;
    this.index = index;
    this.htp = def.intensityMerge === 'HTP';
    this.releaseHold = def.unrecordedFixtures === 'hold';
    this.master = def.masterLevel;

    const marker = new Uint8Array(slotCount);
    for (const cue of def.cues)
      for (let k = 0; k < cue.slots.length; k++) marker[cue.slots[k]!] = 1;
    let n = 0;
    for (let s = 0; s < slotCount; s++) n += marker[s]!;
    this.localSlots = new Int32Array(n);
    this.localOf = new Int32Array(slotCount).fill(-1);
    let l = 0;
    for (let s = 0; s < slotCount; s++) {
      if (marker[s] === 1) {
        this.localSlots[l] = s;
        this.localOf[s] = l++;
      }
    }
    this.cueLocal = def.cues.map((cue) => {
      const local = new Int32Array(cue.slots.length);
      for (let k = 0; k < cue.slots.length; k++) local[k] = this.localOf[cue.slots[k]!]!;
      return local;
    });
    this.value = new Float32Array(n);
    this.from = new Float32Array(n);
    this.to = new Float32Array(n);
    this.grp = new Uint8Array(n);
    this.claim = new Uint8Array(n);
    this.dropAtEnd = new Uint8Array(n);
    this.stamp = new Int32Array(n);
    this.claimPos = new Int32Array(n);
    this.claimList = new Int32Array(n);
    this.linkTaken = new Int32Array(def.cues.length);
  }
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
  private readonly onNotice: PlaybackOptions['onNotice'];
  private readonly createSlotBuffer: NonNullable<PlaybackOptions['createSlotBuffer']>;

  private program: PlaybackProgram | null = null;
  private queue: Command[] = [];
  /** Frame time (ms) and Grand Master x Blackout factor: set by the pipeline before each frame. */
  frameT = 0;
  scale = 1;

  // ---- static per-slot data
  private slotKeys: string[] = [];
  private defaults = new Float32Array(0);
  private isIntensity = new Uint8Array(0);
  private isSnap = new Uint8Array(0);
  private category = new Uint8Array(0);
  private invert = new Uint8Array(0);
  private curve = new Uint8Array(0);
  private scaledBy = new Int32Array(0);
  private outIndex = new Int32Array(0);
  private outBytes = new Uint8Array(0);
  private fixtureOf = new Int32Array(0);
  private fixStart = new Int32Array(1);
  /** Slots grouped by fixture, intensity slots first; `fixIntEnd[f]` ends the intensity part. */
  private fixSlots = new Int32Array(0);
  private fixIntEnd = new Int32Array(0);
  private intensityList = new Int32Array(0);
  private scaledList = new Int32Array(0);
  private transformList = new Int32Array(0);
  private outList = new Int32Array(0);

  // ---- per-frame arrays
  private layer = new Float32Array(0);
  private cur = new Float32Array(0);
  private mergePrio = new Int32Array(0);

  // ---- cuelists
  private cuelists: CuelistRt[] = [];
  private cuelistById = new Map<string, CuelistRt>();
  private order = new Int32Array(0);
  private orderCount = 0;
  private orderDirty = true;
  private activeCount = 0;
  private seqCounter = 0;
  private settings = { backTimeSec: null as number | null, snapAt: 0 as 0 | 0.5 };

  // ---- programmer
  private pClaim = new Uint8Array(0);
  private pCurVal = new Float32Array(0);
  private pCurMix = new Float32Array(0);
  private pFromVal = new Float32Array(0);
  private pToVal = new Float32Array(0);
  private pFromMix = new Float32Array(0);
  private pToMix = new Float32Array(0);
  private pT0 = new Float64Array(0);
  private pT1 = new Float64Array(0);
  private pBusy = new Uint8Array(0);
  private pPos = new Int32Array(0);
  private pList = new Int32Array(0);
  private pCount = 0;
  private pBusyCount = 0;

  // ---- parked
  private kClaim = new Uint8Array(0);
  private kVal = new Float32Array(0);
  private kList = new Int32Array(0);
  private kCount = 0;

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
  private readonly selUsed = new Uint8Array(7);
  private readonly catFade = new Float64Array(5);
  private readonly catDelay = new Float64Array(5);
  /** Group per (selector * 2 + discrete) for the cue being fired / the mark being applied. */
  private readonly keyGroup = new Int8Array(14);
  private readonly leftGroup = new Int8Array(14);
  private curveKind = KIND_LINEAR;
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
    this.wallOffsetMs = options.wallOffsetMs ?? Date.now() - performance.now();
  }

  // ====================================================================================
  // Public command API (queued; applied at the start of the next frame)
  // ====================================================================================

  loadProgram(program: PlaybackProgram): void {
    validateProgram(program);
    this.queue.push({ kind: 'load', program });
  }
  go(cuelistId: string): void {
    this.queue.push({ kind: 'go', cuelistId });
  }
  back(cuelistId: string): void {
    this.queue.push({ kind: 'back', cuelistId });
  }
  jump(cuelistId: string, cueIndex: number): void {
    this.queue.push({ kind: 'jump', cuelistId, cueIndex });
  }
  release(cuelistId: string, timeSec?: number): void {
    this.queue.push({ kind: 'release', cuelistId, timeSec });
  }
  releaseAll(timeSec?: number): void {
    this.queue.push({ kind: 'releaseAll', timeSec });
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
    this.refreshP(rt, this.frameT);
    return this.valueOf(rt, l);
  }

  get currentProgram(): PlaybackProgram | null {
    return this.program;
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
    if (this.queue.length > 0) this.drain(t);
    if (this.activeCount > 0) this.processEvents();
    this.maybeReport();

    let compute = this.forceCompute || scale !== this.lastScale || this.pBusyCount > 0;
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
    const { layer, mergePrio, isIntensity } = this;
    for (let o = 0; o < this.orderCount; o++) {
      const rt = this.cuelists[this.order[o]!]!;
      this.advanceGroups(rt);
      const prio = rt.def.priority;
      const htp = rt.htp;
      const master = rt.master;
      const { claimList, localSlots, grp, value, from, to, gP } = rt;
      for (let i = rt.claimCount - 1; i >= 0; i--) {
        const l = claimList[i]!;
        const g = grp[l]!;
        let v = g === 0 ? value[l]! : from[l]! + (to[l]! - from[l]!) * gP[g]!;
        const s = localSlots[l]!;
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
          layer[s] = v; // non-intensity: later lists (higher priority / more recent) overwrite
        }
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

  /** Stage `virtualDimmer`: `scaledBy` slots are multiplied by their virtual dimmer. */
  stageVirtualDimmer(): void {
    if (!this.computeFrame) return;
    const { cur, scaledList, scaledBy } = this;
    for (let i = 0; i < scaledList.length; i++) {
      const s = scaledList[i]!;
      cur[s] = cur[s]! * cur[scaledBy[s]!]!;
    }
  }

  /** Stage `outputTransform`: invert, then the dimmer curve for intensity slots. */
  stageOutputTransform(): void {
    if (!this.computeFrame) return;
    const { cur, transformList, invert, curve, isIntensity } = this;
    for (let i = 0; i < transformList.length; i++) {
      const s = transformList[i]!;
      let v = cur[s]!;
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
      try {
        this.execute(command, t);
      } catch (error) {
        this.notice(`playback command ${command.kind} failed: ${errorMessage(error)}`);
      }
    }
    this.forceCompute = true;
  }

  private execute(command: Command, t: number): void {
    switch (command.kind) {
      case 'load':
        this.applyProgram(command.program, t);
        break;
      case 'go':
        this.cmdGo(command.cuelistId, t);
        break;
      case 'back':
        this.cmdBack(command.cuelistId, t);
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
    const idx = !rt.active || rt.releasing ? 0 : this.nextIndex(rt);
    if (idx < 0) return; // end of list without wrap: nothing to do
    this.fireCue(rt, idx, t, true, false);
  }

  private cmdBack(cuelistId: string, t: number): void {
    const rt = this.find(cuelistId);
    if (!rt || !rt.active || rt.releasing) return;
    let idx = rt.cueIndex - 1;
    if (idx < 0) idx = rt.def.wrap ? rt.def.cues.length - 1 : -1;
    if (idx < 0) return;
    this.fireCue(rt, idx, t, true, true);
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
    let fadeIn: number;
    let delayIn: number;
    let fadeOut: number;
    let delayOut: number;
    if (back && backTime !== null) {
      fadeIn = fadeOut = backTime;
      delayIn = delayOut = 0;
      this.catFade.fill(backTime);
      this.catDelay.fill(0);
    } else {
      fadeIn = timing.fadeInSec;
      delayIn = timing.delayInSec;
      fadeOut = timing.fadeOutSec;
      delayOut = timing.delayOutSec;
      for (let c = 0; c < 5; c++) {
        const override = timing.byCategory[CATEGORY_NAMES[c]!];
        this.catFade[c] = override ? override.fadeSec : fadeIn;
        this.catDelay[c] = override ? override.delaySec : delayIn;
      }
    }
    this.selT0[0] = t + delayIn * 1000;
    this.selFade[0] = fadeIn * 1000;
    this.selT0[1] = t + delayOut * 1000;
    this.selFade[1] = fadeOut * 1000;
    for (let c = 0; c < 5; c++) {
      this.selT0[2 + c] = t + this.catDelay[c]! * 1000;
      this.selFade[2 + c] = this.catFade[c]! * 1000;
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

  /** Group for selector `sel` of the current timing scratch (normal transitions). */
  private groupFor(rt: CuelistRt, cache: Int8Array, sel: number, discrete: number): number {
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
    const g = this.newGroup(rt, t0, t1, kind, false);
    cache[key] = g;
    return g;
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
    const t = this.frameT;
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
      rt.value[l] = rt.to[l]!;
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
    return g === 0 ? rt.value[l]! : rt.from[l]! + (rt.to[l]! - rt.from[l]!) * rt.gP[g]!;
  }

  private fireCue(rt: CuelistRt, idx: number, t: number, manual: boolean, isBack: boolean): void {
    const cue = rt.def.cues[idx]!;
    if (!rt.active) {
      rt.active = true;
      this.activeCount++;
      this.orderDirty = true;
    }
    if (manual) {
      rt.seq = ++this.seqCounter;
      this.orderDirty = true;
    }
    rt.releasing = false;
    this.resolveTiming(cue.timing, isBack, t);
    // Progress of the *old* groups at `t` (current values), then start over with fresh groups.
    this.refreshP(rt, t);
    rt.nextGroup = 1;
    rt.busyGroups = 0;
    this.keyGroup.fill(0);
    this.leftGroup.fill(0);
    const selUsed = this.selUsed;
    selUsed.fill(0);

    const { layer, isIntensity, isSnap, category, keyGroup } = this;
    const { value, from: fromA, to: toA, grp, claim, dropAtEnd, stamp: stampA, gP } = rt;
    const local = rt.cueLocal[idx]!;
    const slots = cue.slots;
    const values = cue.values;
    const stamp = ++rt.stampCounter;
    const htp = rt.htp;

    for (let k = 0; k < slots.length; k++) {
      const s = slots[k]!;
      const l = local[k]!;
      const to = values[k]!;
      const intensity = isIntensity[s] === 1;
      let from: number;
      if (claim[l] === 1) {
        const g = grp[l]!;
        from = g === 0 ? value[l]! : fromA[l]! + (toA[l]! - fromA[l]!) * gP[g]!;
      } else {
        // Not claimed: start from what the stack below shows (intensity HTP: from 0).
        from = intensity && htp ? 0 : layer[s]!;
        claim[l] = 1;
        rt.claimPos[l] = rt.claimCount;
        rt.claimList[rt.claimCount++] = l;
      }
      stampA[l] = stamp;
      dropAtEnd[l] = 0;
      const sel = intensity ? (to >= from ? 0 : 1) : 2 + category[s]!;
      selUsed[sel] = 1;
      if (from === to) {
        value[l] = to;
        grp[l] = 0;
        continue;
      }
      const discrete = isSnap[s]!;
      const key = sel * 2 + discrete;
      let g = keyGroup[key]!;
      if (g === 0) g = this.groupFor(rt, keyGroup, sel, discrete);
      fromA[l] = from;
      toA[l] = to;
      grp[l] = g;
    }

    // Nominal end of the cue: the longest fade among the categories it actually sets.
    let complete = t;
    for (let sel = 0; sel < 7; sel++) {
      if (selUsed[sel] === 1) {
        const end = this.selT0[sel]! + this.selFade[sel]!;
        if (end > complete) complete = end;
      }
    }

    // Slots the cuelist holds but this cue does not set: release them or hold them as they are.
    // (Every cue slot is claimed now, so there are leftovers only if more are claimed than set.)
    for (let i = rt.claimCount > slots.length ? rt.claimCount - 1 : -1; i >= 0; i--) {
      const l = rt.claimList[i]!;
      if (stampA[l] === stamp) continue;
      const g = grp[l]!;
      const current = g === 0 ? value[l]! : fromA[l]! + (toA[l]! - fromA[l]!) * gP[g]!;
      if (rt.releaseHold) {
        value[l] = current;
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
        if (end > complete) complete = end;
      }
      fromA[l] = current;
      grp[l] = lg;
      dropAtEnd[l] = 1;
    }

    rt.cueIndex = idx;
    rt.startMs = t;
    rt.completeAt = complete;
    rt.completed = false;
    rt.triggerAt = Infinity;
    this.scheduleTrigger(rt);
    this.stateDirty = true;
    this.emitCue('started', rt, cue, t);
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
      if (!rt.active) continue;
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
    this.emitCue('completed', rt, cue, at);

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
   * sets one (so a colour-only cuelist never moves fixtures it does not light).
   */
  private markAhead(rt: CuelistRt, nextIdx: number, t: number): void {
    const cue = rt.def.cues[nextIdx]!;
    const cueSlots = cue.slots;
    const local = rt.cueLocal[nextIdx]!;
    this.resolveTiming(cue.timing, false, t);
    for (let c = 0; c < 5; c++) this.selT0[2 + c] = t; // no delay for a preset
    this.refreshP(rt, t);
    const markGroups = this.leftGroup; // scratch, free between cue fires
    markGroups.fill(0);
    let marked = 0;
    const { layer, isSnap, category, fixStart, fixSlots, fixIntEnd } = this;
    const fixtureCount = fixStart.length - 1;
    for (let f = 0; f < fixtureCount; f++) {
      const end = fixStart[f + 1]!;
      const intEnd = fixIntEnd[f]!;
      let dark = true;
      let controlled = false;
      for (let j = fixStart[f]!; j < intEnd; j++) {
        const s = fixSlots[j]!;
        const l = rt.localOf[s]!;
        if (l >= 0 && rt.claim[l] === 1) {
          controlled = true;
          if (this.valueOf(rt, l) > EPS) {
            dark = false;
            break;
          }
        } else if (!controlled && lowerBound(cueSlots, s) >= 0) {
          controlled = true;
        }
      }
      if (!dark || !controlled) continue;
      let any = false;
      for (let j = intEnd; j < end; j++) {
        const s = fixSlots[j]!;
        const k = lowerBound(cueSlots, s);
        if (k < 0) continue;
        const l = local[k]!;
        const to = cue.values[k]!;
        const claimed = rt.claim[l] === 1;
        const from = claimed ? this.valueOf(rt, l) : layer[s]!;
        if (claimed && Math.abs(from - to) <= EPS && rt.dropAtEnd[l] === 0) continue;
        if (!claimed) this.addClaim(rt, l);
        rt.dropAtEnd[l] = 0;
        any = true;
        if (from === to) {
          rt.value[l] = to;
          rt.grp[l] = 0;
          continue;
        }
        const g = this.groupFor(rt, markGroups, 2 + category[s]!, isSnap[s]!);
        rt.from[l] = from;
        rt.to[l] = to;
        rt.grp[l] = g;
      }
      if (any) marked++;
    }
    rt.lastMarked = marked;
    if (marked > 0) this.stateDirty = true;
  }

  private releaseList(rt: CuelistRt, t: number, timeSec: number | undefined): void {
    if (!rt.active || rt.releasing) return;
    const sec = Math.max(0, timeSec ?? rt.def.releaseTimeSec);
    rt.releaseCueId = rt.def.cues[rt.cueIndex]?.id ?? null;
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
    }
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
    if (cueId !== null) {
      this.onCueEvent?.({
        kind: 'released',
        cuelistId: rt.def.id,
        cueId,
        at: this.wallOffsetMs + at,
      });
    }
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
    rt.nextGroup = 1;
    rt.busyGroups = 0;
    rt.linkTaken.fill(0);
    if (rt.active) {
      rt.active = false;
      this.activeCount--;
      this.orderDirty = true;
    }
    rt.releasing = false;
    rt.cueIndex = -1;
    rt.completed = true;
    rt.triggerAt = Infinity;
  }

  /** Activate a (cleared) cuelist directly on a cue with no fade (restart / reload). */
  private snapActivate(rt: CuelistRt, idx: number, t: number): void {
    const cue = rt.def.cues[idx]!;
    const local = rt.cueLocal[idx]!;
    rt.active = true;
    this.activeCount++;
    this.orderDirty = true;
    rt.releasing = false;
    for (let k = 0; k < cue.slots.length; k++) {
      const l = local[k]!;
      if (rt.claim[l] === 0) this.addClaim(rt, l);
      rt.value[l] = cue.values[k]!;
      rt.grp[l] = 0;
      rt.dropAtEnd[l] = 0;
    }
    rt.cueIndex = idx;
    rt.startMs = t;
    rt.completeAt = t;
    rt.completed = true;
    this.scheduleTrigger(rt);
    this.stateDirty = true;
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

  private applyProgram(program: PlaybackProgram, t: number): void {
    this.base.fill(0);
    const oldKeys = this.slotKeys;
    const oldCuelists = this.cuelists;
    const oldProgrammer = this.snapshotProgrammer(t);
    const oldParked = this.snapshotParked();

    const slots = program.slots;
    const n = slots.length;
    this.program = program;
    this.programVersion = program.version;
    this.slotCount = n;
    this.settings = { ...program.settings };
    this.slotKeys = slots.map((s) => s.key);

    const keyToIndex = new Map<string, number>();
    this.defaults = new Float32Array(n);
    this.isIntensity = new Uint8Array(n);
    this.isSnap = new Uint8Array(n);
    this.category = new Uint8Array(n);
    this.invert = new Uint8Array(n);
    this.curve = new Uint8Array(n);
    this.scaledBy = new Int32Array(n).fill(-1);
    this.outIndex = new Int32Array(n).fill(-1);
    this.outBytes = new Uint8Array(n);
    this.fixtureOf = new Int32Array(n);
    const fixtureIndex = new Map<string, number>();
    const intensityList: number[] = [];
    const scaledList: number[] = [];
    const transformList: number[] = [];
    const outList: number[] = [];
    let skipped = 0;
    for (let s = 0; s < n; s++) {
      const slot = slots[s]!;
      keyToIndex.set(slot.key, s);
      this.defaults[s] = slot.default;
      this.isIntensity[s] = slot.intensity ? 1 : 0;
      this.isSnap[s] = slot.snap ? 1 : 0;
      this.category[s] = CATEGORY_INDEX[slot.category] ?? 4;
      this.invert[s] = slot.invert ? 1 : 0;
      this.curve[s] = slot.curve;
      this.scaledBy[s] = slot.scaledBy;
      let f = fixtureIndex.get(slot.fixtureId);
      if (f === undefined) {
        f = fixtureIndex.size;
        fixtureIndex.set(slot.fixtureId, f);
      }
      this.fixtureOf[s] = f;
      if (slot.intensity) intensityList.push(s);
      if (slot.scaledBy >= 0) scaledList.push(s);
      if (slot.invert || (slot.intensity && slot.curve !== 0)) transformList.push(s);
      if (slot.universe > 0) {
        const bytes = slot.resolution / 8;
        if (
          slot.universe > this.universeCount ||
          slot.address < 1 ||
          slot.address + bytes - 1 > 512
        ) {
          skipped++;
        } else {
          this.outIndex[s] = (slot.universe - 1) * CHANNELS_PER_UNIVERSE + slot.address - 1;
          this.outBytes[s] = bytes;
          outList.push(s);
        }
      }
    }
    if (skipped > 0) {
      this.notice(
        `${skipped} slot(s) address a universe/channel outside the engine and are not output`,
      );
    }
    this.intensityList = Int32Array.from(intensityList);
    this.scaledList = Int32Array.from(scaledList);
    this.transformList = Int32Array.from(transformList);
    this.outList = Int32Array.from(outList);

    // Fixture -> slots (CSR).
    const fixtureCount = fixtureIndex.size;
    this.fixStart = new Int32Array(fixtureCount + 1);
    for (let s = 0; s < n; s++) this.fixStart[this.fixtureOf[s]! + 1]!++;
    for (let f = 0; f < fixtureCount; f++) this.fixStart[f + 1]! += this.fixStart[f]!;
    this.fixSlots = new Int32Array(n);
    this.fixIntEnd = new Int32Array(fixtureCount);
    const fill = this.fixStart.slice(0, fixtureCount);
    for (let s = 0; s < n; s++) {
      if (this.isIntensity[s] === 1) this.fixSlots[fill[this.fixtureOf[s]!]!++] = s;
    }
    for (let f = 0; f < fixtureCount; f++) this.fixIntEnd[f] = fill[f]!;
    for (let s = 0; s < n; s++) {
      if (this.isIntensity[s] !== 1) this.fixSlots[fill[this.fixtureOf[s]!]!++] = s;
    }

    this.layer = new Float32Array(n);
    this.layer.set(this.defaults);
    this.cur = new Float32Array(n);
    this.mergePrio = new Int32Array(n).fill(NO_PRIORITY);
    this.published = this.createSlotBuffer(n, program.version);

    // Programmer and parked: re-created at the new size, then remapped by slot key.
    this.pClaim = new Uint8Array(n);
    this.pCurVal = new Float32Array(n);
    this.pCurMix = new Float32Array(n);
    this.pFromVal = new Float32Array(n);
    this.pToVal = new Float32Array(n);
    this.pFromMix = new Float32Array(n);
    this.pToMix = new Float32Array(n);
    this.pT0 = new Float64Array(n);
    this.pT1 = new Float64Array(n);
    this.pBusy = new Uint8Array(n);
    this.pPos = new Int32Array(n);
    this.pList = new Int32Array(n);
    this.pCount = 0;
    this.pBusyCount = 0;
    this.kClaim = new Uint8Array(n);
    this.kVal = new Float32Array(n);
    this.kList = new Int32Array(n);
    this.kCount = 0;
    for (const entry of oldProgrammer) {
      const s = keyToIndex.get(entry.key);
      if (s === undefined) continue;
      this.pClaim[s] = 1;
      this.pPos[s] = this.pCount;
      this.pList[this.pCount++] = s;
      this.pCurVal[s] = entry.value;
      this.pCurMix[s] = entry.mix;
    }
    for (const entry of oldParked) {
      const s = keyToIndex.get(entry.key);
      if (s === undefined) continue;
      this.kClaim[s] = 1;
      this.kVal[s] = entry.value;
      this.kList[this.kCount++] = s;
    }

    // Cuelists: new runtime, carrying state by cuelist id / cue id / slot key.
    const previousById = new Map<string, CuelistRt>();
    for (const rt of oldCuelists) previousById.set(rt.def.id, rt);
    this.cuelists = [];
    this.cuelistById = new Map();
    this.order = new Int32Array(program.cuelists.length);
    this.orderCount = 0;
    this.activeCount = 0;
    this.orderDirty = true;
    program.cuelists.forEach((def, index) => {
      const rt = new CuelistRt(def, index, n);
      this.cuelists.push(rt);
      this.cuelistById.set(def.id, rt);
      const old = previousById.get(def.id);
      if (!old) return;
      rt.master = old.master;
      if (!old.active || old.releasing || def.cues.length === 0) return;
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
          const s = keyToIndex.get(oldKeys[old.localSlots[ol]!]!);
          if (s === undefined) continue;
          const l = rt.localOf[s]!;
          if (l < 0 || rt.claim[l] === 1) continue;
          this.addClaim(rt, l);
          rt.value[l] = this.valueOf(old, ol);
        }
      }
    });
    for (const rt of this.cuelists) this.seqCounter = Math.max(this.seqCounter, rt.seq);
    this.stateDirty = true;
    this.forceCompute = true;
  }

  private snapshotProgrammer(t: number): { key: string; value: number; mix: number }[] {
    const out: { key: string; value: number; mix: number }[] = [];
    for (let i = 0; i < this.pCount; i++) {
      const s = this.pList[i]!;
      if (this.pBusy[s] === 1) this.evalProgrammer(s, t);
      if (this.pClaim[s] === 0) continue;
      out.push({ key: this.slotKeys[s]!, value: this.pCurVal[s]!, mix: this.pCurMix[s]! });
    }
    return out;
  }

  private snapshotParked(): { key: string; value: number }[] {
    const out: { key: string; value: number }[] = [];
    for (let i = 0; i < this.kCount; i++) {
      const s = this.kList[i]!;
      out.push({ key: this.slotKeys[s]!, value: this.kVal[s]! });
    }
    return out;
  }

  // ====================================================================================
  // Reporting
  // ====================================================================================

  private stateOf(rt: CuelistRt, t: number): CuelistRuntimeState {
    const cues = rt.def.cues;
    const live = rt.active && !rt.releasing;
    let progress = 1;
    if (rt.releasing) {
      const span = rt.releaseAt - rt.releaseStartMs;
      progress = span <= 0 ? 1 : clamp01((t - rt.releaseStartMs) / span);
    } else if (rt.active && !rt.completed) {
      const span = rt.completeAt - rt.startMs;
      progress = span <= 0 ? 1 : clamp01((t - rt.startMs) / span);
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
    };
  }

  private maybeReport(): void {
    const t = this.frameT;
    if (!this.onPlayback) {
      this.stateDirty = false;
      return;
    }
    if (this.stateDirty || (this.reporting && t - this.lastReportAt >= REPORT_INTERVAL_MS)) {
      this.stateDirty = false;
      this.lastReportAt = t;
      this.onPlayback(this.getStates(t), this.programVersion);
    }
  }

  private emitCue(kind: CueEvent['kind'], rt: CuelistRt, cue: ProgramCue, at: number): void {
    this.onCueEvent?.({ kind, cuelistId: rt.def.id, cueId: cue.id, at: this.wallOffsetMs + at });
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
    }
  }
}
