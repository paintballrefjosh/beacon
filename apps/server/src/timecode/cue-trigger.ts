import { convertFrames, parseTimecodeFrames, rateInfo } from '@beacon/core';
import type { CuelistTimecode, ProgramTimecodeCuelist, TimecodeRate } from '@beacon/core';

/** One position report of a timecode source. */
export interface TimecodeUpdate {
  sourceId: string;
  /** Absolute frames at `rate` (frames since 00:00:00:00). */
  frames: number;
  rate: TimecodeRate;
  running: boolean;
  direction: 'forward' | 'backward' | null;
  /** The source says the position jumped (full-frame message, non-continuing assembly, locate). */
  locate: boolean;
}

export type TimecodeAction =
  | {
      kind: 'jump';
      cuelistId: string;
      cueId: string;
      cueNumber: string;
      reason: 'crossing' | 'chase';
    }
  | { kind: 'release'; cuelistId: string };

interface Trigger {
  frame: number;
  cueId: string;
  cueNumber: string;
}

interface ListState {
  def: ProgramTimecodeCuelist;
  signature: string;
  /** Effective (cuelist-rate, offset) frame of the previous update; null = nothing seen yet. */
  lastFrame: number | null;
  /** Cues with a frame above this (and up to the current frame) are fired while running. */
  evalFrom: number | null;
  /** A rewind happened: resolve the position (chase) at the next non-backward update. */
  needsChase: boolean;
  firedCueId: string | null;
  firedAt: number;
  /** Trigger frames per rate, sorted by frame then cue order. */
  parsed: Map<TimecodeRate, Trigger[]>;
}

export interface CueTriggerOptions {
  /** Whether `cueId` is already the active cue of `cuelistId` (a chase then does nothing). */
  isActive?: (cuelistId: string, cueId: string) => boolean;
}

/** How long after firing a cue a chase to the same cue is skipped (engine report lag). */
const RECENT_FIRE_MS = 500;
/** An MTC stream that starts without a full frame is first seen about this many frames late. */
const START_LATENCY_FRAMES = 2;

/**
 * Decides which timecode-triggered cue to fire for each timecode update. Pure and
 * deterministic: no timers, no I/O (the service runs the returned actions as `cuelist.jump` /
 * `cuelist.release`).
 *
 * Rules (per cuelist with timecode enabled whose `source` matches the update):
 *
 * - `effective = convert(frames to the cuelist's rate) + offsetFrames`.
 * - **Running forward, continuous** (the position moves 0..1 s forward from the previous
 *   update): every cue whose frame lies in `(evalFrom, effective]` has been crossed; only the
 *   **last** one fires (earlier ones, including cues sharing a frame, are superseded: the later
 *   cue in cue order wins). Each frame is crossed once, so a cue fires once per pass.
 * - **Discontinuity** (first update, a jump of more than a second, a backward step, a locate the
 *   source reports, or the end of a rewind): in `chase` mode, jump to the last cue at or before
 *   the position (also while stopped), or release the cuelist when the position is before the
 *   first cue and the cuelist was last driven by timecode; in `trigger` mode, fire nothing and
 *   arm the position, so the cue exactly at the landing frame fires when the transport runs.
 * - **Stopped**: nothing fires (apart from a chase on a locate). Resuming from the same frame
 *   continues without firing the frame it stopped on again.
 * - **Running backward**: nothing fires; the position is resolved (chase) once it stops or turns.
 */
export class CueTriggerEngine {
  readonly #lists = new Map<string, ListState>();
  readonly #isActive: (cuelistId: string, cueId: string) => boolean;

  constructor(options: CueTriggerOptions = {}) {
    this.#isActive = options.isActive ?? (() => false);
  }

  /** Replace the configured cuelists (a new program). State of unchanged settings is kept. */
  setCuelists(lists: readonly ProgramTimecodeCuelist[]): void {
    const keep = new Set<string>();
    for (const def of lists) {
      keep.add(def.cuelistId);
      const signature = JSON.stringify(def.timecode);
      const old = this.#lists.get(def.cuelistId);
      const same = old?.signature === signature;
      this.#lists.set(def.cuelistId, {
        def,
        signature,
        lastFrame: same ? old.lastFrame : null,
        evalFrom: same ? old.evalFrom : null,
        needsChase: same ? old.needsChase : false,
        firedCueId: same ? old.firedCueId : null,
        firedAt: same ? old.firedAt : 0,
        parsed: new Map(),
      });
    }
    for (const id of [...this.#lists.keys()]) if (!keep.has(id)) this.#lists.delete(id);
  }

  /** Forget the positions seen from a source (it disconnected): the next update is a first. */
  resetSource(sourceId: string): void {
    for (const st of this.#lists.values()) {
      if (st.def.timecode.source !== sourceId) continue;
      st.lastFrame = null;
      st.evalFrom = null;
      st.needsChase = false;
    }
  }

  update(u: TimecodeUpdate, nowMs: number): TimecodeAction[] {
    const actions: TimecodeAction[] = [];
    for (const st of this.#lists.values()) {
      if (!st.def.timecode.enabled || st.def.timecode.source !== u.sourceId) continue;
      this.#updateList(st, u, nowMs, actions);
    }
    return actions;
  }

  #triggers(st: ListState, rate: TimecodeRate): Trigger[] {
    let list = st.parsed.get(rate);
    if (!list) {
      list = [];
      st.def.cues.forEach((cue) => {
        const frame = parseTimecodeFrames(cue.frame, rate);
        if (frame !== null) list!.push({ frame, cueId: cue.cueId, cueNumber: cue.cueNumber });
      });
      // Stable: cues of equal frame stay in cue order.
      list.sort((a, b) => a.frame - b.frame);
      st.parsed.set(rate, list);
    }
    return list;
  }

  #updateList(st: ListState, u: TimecodeUpdate, nowMs: number, out: TimecodeAction[]): void {
    const tc: CuelistTimecode = st.def.timecode;
    const rate = tc.rate ?? u.rate;
    const eff = convertFrames(u.frames, u.rate, rate) + (tc.offsetFrames ?? 0);
    const triggers = this.#triggers(st, rate);

    if (u.running && u.direction === 'backward') {
      st.needsChase = true;
      st.evalFrom = eff - 1;
      st.lastFrame = eff;
      return;
    }

    const prev = st.lastFrame;
    st.lastFrame = eff;
    const window = rateInfo(rate).nominalFps;
    const discontinuity =
      st.needsChase ||
      prev === null ||
      eff < prev ||
      eff - prev > window ||
      (u.locate && eff - prev > START_LATENCY_FRAMES);

    if (discontinuity) {
      st.needsChase = false;
      if (tc.followMode === 'chase') {
        st.evalFrom = eff;
        const target = lastAtOrBefore(triggers, eff);
        if (target) {
          const skip =
            this.#isActive(st.def.cuelistId, target.cueId) ||
            (st.firedCueId === target.cueId && nowMs - st.firedAt < RECENT_FIRE_MS);
          if (!skip) this.#fire(st, target, 'chase', nowMs, out);
        } else if (st.firedCueId !== null) {
          st.firedCueId = null;
          out.push({ kind: 'release', cuelistId: st.def.cuelistId });
        }
        return;
      }
      st.evalFrom = prev === null && u.running ? eff - 1 - START_LATENCY_FRAMES : eff - 1;
    }

    if (!u.running) return;
    const from = st.evalFrom ?? eff - 1;
    if (eff > from) {
      const crossed = lastAtOrBefore(triggers, eff, from);
      if (crossed) this.#fire(st, crossed, 'crossing', nowMs, out);
      st.evalFrom = eff;
    }
  }

  #fire(
    st: ListState,
    trigger: Trigger,
    reason: 'crossing' | 'chase',
    nowMs: number,
    out: TimecodeAction[],
  ): void {
    st.firedCueId = trigger.cueId;
    st.firedAt = nowMs;
    out.push({
      kind: 'jump',
      cuelistId: st.def.cuelistId,
      cueId: trigger.cueId,
      cueNumber: trigger.cueNumber,
      reason,
    });
  }
}

/** The last trigger with `after < frame <= at` (`after` omitted: any frame up to `at`). */
function lastAtOrBefore(triggers: readonly Trigger[], at: number, after?: number): Trigger | null {
  let lo = 0;
  let hi = triggers.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((triggers[mid] as Trigger).frame <= at) lo = mid + 1;
    else hi = mid;
  }
  const found = triggers[lo - 1];
  if (!found) return null;
  return after !== undefined && found.frame <= after ? null : found;
}
