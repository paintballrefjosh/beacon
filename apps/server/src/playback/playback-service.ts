import { BeaconError, cueNumberToHundredths } from '@beacon/core';
import type {
  Id,
  CuelistPlaybackState,
  CuelistRuntimeState,
  MastersEvent,
  PlaybackEvent,
  PlaybackState,
  ProgramCuelist,
} from '@beacon/core';
import type { EngineFacade } from '../engine/facade.js';
import type { EventBus } from '../events/bus.js';
import type { LiveState } from '../services.js';
import type { CompiledShow, ProgramService } from './program-service.js';

/** How long a transport command waits for the engine to report the new state. */
export const TRANSPORT_WAIT_MS = 60;

export interface TransportResult {
  cuelistId: Id<'Cuelist'>;
  activeCueId: Id<'Cue'> | null;
  activeCueNumber: string | null;
}

/** What a transport command is expected to do (used to recognise the engine's answer). */
type Prediction = { cueId: string | null };

/**
 * Playback state of the open show (SPEC §5.5, §9.4): the latest cuelist runtime states the
 * engine reported, shaped with cue numbers and names, plus the transport commands' helper.
 *
 * The engine applies a command on its next frame (about 23 ms), so a transport command does not
 * know the resulting state yet. {@link transport} predicts it (GO: the list's next cue, back:
 * the previous one, jump: the target, release: none), calls the engine, then waits up to
 * {@link TRANSPORT_WAIT_MS} for a `playback` event that matches the prediction and returns
 * that real state. If none arrives in time it returns the actual state when it has changed
 * (e.g. a follow chain moved on further), else the prediction.
 *
 * It also publishes `playback` events to the WebSocket bus (one per cuelist whose state
 * changed, so at most the engine's 10 Hz plus every transition) and cue events as
 * `cue.events`.
 */
export class PlaybackService {
  readonly #engine: EngineFacade;
  readonly #program: ProgramService;
  readonly #bus: EventBus;
  readonly #live: LiveState;
  readonly #states = new Map<string, CuelistRuntimeState>();
  /** Last published JSON per cuelist, to send only changes. */
  readonly #published = new Map<string, string>();
  #programVersion = 0;
  #waiters = new Set<() => void>();
  #unsubscribers: (() => void)[] = [];

  constructor(options: {
    engine: EngineFacade;
    program: ProgramService;
    bus: EventBus;
    live: LiveState;
  }) {
    this.#engine = options.engine;
    this.#program = options.program;
    this.#bus = options.bus;
    this.#live = options.live;
  }

  start(): void {
    this.#unsubscribers.push(
      this.#engine.onPlayback(({ states, programVersion }) => {
        this.#programVersion = programVersion;
        for (const state of states) this.#states.set(state.cuelistId, state);
        this.#publish();
        for (const wake of [...this.#waiters]) wake();
      }),
      this.#engine.onCueEvent((event) => {
        const def = this.#def(event.cuelistId);
        const cue = def?.cues.find((c) => c.id === event.cueId);
        this.#bus.publish({
          topic: 'cue.events',
          data: {
            kind: event.kind,
            cuelistId: event.cuelistId,
            cueId: event.cueId,
            cueNumber: cue?.number ?? null,
            cueName: cue?.name ?? null,
            at: event.at,
          },
        });
      }),
      this.#program.onLoaded(() => {
        // Lists that no longer exist drop out; the new program's names/numbers go out.
        const ids = new Set(this.#program.current()?.program.cuelists.map((l) => l.id));
        for (const id of [...this.#states.keys()]) if (!ids.has(id)) this.#states.delete(id);
        for (const id of [...this.#published.keys()]) if (!ids.has(id)) this.#published.delete(id);
        this.#publish();
      }),
    );
  }

  stop(): void {
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
  }

  #def(cuelistId: string): ProgramCuelist | undefined {
    return this.#program.current()?.program.cuelists.find((l) => l.id === cuelistId);
  }

  // ---- state -------------------------------------------------------------------------------

  /** The state of one cuelist of the current program, resolved to cue numbers and names. */
  cuelistState(def: ProgramCuelist, compiled: CompiledShow): CuelistPlaybackState {
    const st = this.#states.get(def.id);
    const active = st?.activeCueId ? def.cues.findIndex((c) => c.id === st.activeCueId) : -1;
    const activeCue = active >= 0 ? def.cues[active] : undefined;
    let nextIndex: number;
    if (st && this.#programVersion === compiled.version) nextIndex = st.nextCueIndex;
    else nextIndex = nextIndexOf(def, active);
    const nextCue = nextIndex >= 0 ? def.cues[nextIndex] : undefined;
    return {
      cuelistId: def.id as Id<'Cuelist'>,
      number: def.number,
      name: def.name,
      activeCueId: (activeCue?.id ?? null) as Id<'Cue'> | null,
      activeCueNumber: activeCue?.number ?? null,
      activeCueName: activeCue ? activeCue.name : null,
      nextCueId: (nextCue?.id ?? null) as Id<'Cue'> | null,
      nextCueNumber: nextCue?.number ?? null,
      progress: activeCue ? (st?.progress ?? 1) : 1,
      pendingTriggerSec: activeCue ? (st?.pendingTriggerSec ?? null) : null,
      master: st?.master ?? def.masterLevel,
      releasing: st?.releasing ?? false,
    };
  }

  /** `GET /playback`. */
  snapshot(): PlaybackState {
    const compiled = this.#program.current();
    return {
      programVersion: compiled?.version ?? 0,
      grandMaster: this.#live.grandMaster,
      blackout: this.#live.blackout,
      cuelists: compiled
        ? compiled.program.cuelists.map((def) => this.cuelistState(def, compiled))
        : [],
    };
  }

  /** The `playback` WS event payload of one cuelist state. */
  static eventOf(state: CuelistPlaybackState, programVersion: number): PlaybackEvent {
    return {
      cuelistId: state.cuelistId,
      activeCue: state.activeCueNumber,
      progress: state.progress,
      activeCueId: state.activeCueId,
      activeCueName: state.activeCueName,
      nextCue: state.nextCueNumber,
      master: state.master,
      releasing: state.releasing,
      pendingTriggerSec: state.pendingTriggerSec,
      programVersion,
    };
  }

  // ---- masters -----------------------------------------------------------------------------

  /** The `playback` event describing the Grand Master and blackout. */
  mastersEvent(): MastersEvent {
    return { type: 'masters', grandMaster: this.#live.grandMaster, blackout: this.#live.blackout };
  }

  /** Set the Grand Master (0..1) and publish the change on the `playback` topic. */
  setGrandMaster(level: number): void {
    this.#engine.setGrandMaster(level);
    this.#live.grandMaster = level;
    this.#publishMasters();
  }

  /** Switch blackout and publish the change on the `playback` topic. */
  setBlackout(on: boolean): void {
    this.#engine.setBlackout(on);
    this.#live.blackout = on;
    this.#publishMasters();
  }

  #publishMasters(): void {
    this.#bus.publish({ topic: 'playback', data: this.mastersEvent() });
  }

  /** Current `playback` events for every cuelist (sent to a client that just subscribed). */
  snapshotEvents(): PlaybackEvent[] {
    const { programVersion, cuelists } = this.snapshot();
    return cuelists.map((state) => PlaybackService.eventOf(state, programVersion));
  }

  #publish(): void {
    const compiled = this.#program.current();
    if (!compiled) return;
    for (const def of compiled.program.cuelists) {
      const event = PlaybackService.eventOf(this.cuelistState(def, compiled), compiled.version);
      const json = JSON.stringify(event);
      if (this.#published.get(def.id) === json) continue;
      this.#published.set(def.id, json);
      this.#bus.publish({ topic: 'playback', data: event });
    }
  }

  /** The id of the cue a cuelist is on (null when it is not active). */
  activeCueOf(cuelistId: string): string | null {
    return this.#states.get(cuelistId)?.activeCueId ?? null;
  }

  /** Number of active (not released) cuelists. */
  activeCount(): number {
    let n = 0;
    for (const st of this.#states.values()) if (st.activeCueIndex >= 0) n++;
    return n;
  }

  // ---- transport ---------------------------------------------------------------------------

  /** The cuelist of the current program, or NOT_FOUND / CONFLICT. Compiles pending changes. */
  require(cuelistId: string): { def: ProgramCuelist; compiled: CompiledShow } {
    const compiled = this.#program.ensureFresh();
    if (!compiled?.showId) throw BeaconError.conflict('No show is open');
    const def = compiled.program.cuelists.find((l) => l.id === cuelistId);
    if (!def) throw BeaconError.notFound('Cuelist not found', { cuelistId });
    return { def, compiled };
  }

  /** Index of the cue with this number (or id) in the program's cuelist, or -1. */
  static cueIndexOf(
    def: ProgramCuelist,
    ref: { cueId?: string | undefined; cueNumber?: string | undefined },
  ): number {
    if (ref.cueId !== undefined) return def.cues.findIndex((c) => c.id === ref.cueId);
    const h = cueNumberToHundredths(ref.cueNumber ?? '');
    return def.cues.findIndex((c) => cueNumberToHundredths(c.number) === h);
  }

  /** The cue GO / back would land on, for the prediction. */
  predictGo(def: ProgramCuelist): Prediction {
    const st = this.#states.get(def.id);
    const active = st?.activeCueId ? def.cues.findIndex((c) => c.id === st.activeCueId) : -1;
    const next = nextIndexOf(def, active);
    return { cueId: next >= 0 ? (def.cues[next]?.id ?? null) : (def.cues[active]?.id ?? null) };
  }

  predictBack(def: ProgramCuelist): Prediction {
    const st = this.#states.get(def.id);
    const active = st?.activeCueId ? def.cues.findIndex((c) => c.id === st.activeCueId) : -1;
    if (active < 0) return { cueId: null };
    let target = active - 1;
    if (target < 0) target = def.wrap ? def.cues.length - 1 : active;
    return { cueId: def.cues[target]?.id ?? null };
  }

  /**
   * Run a transport command on the engine and return the resulting state of the cuelist (see
   * the class comment for how the answer is obtained).
   */
  async transport(
    def: ProgramCuelist,
    run: () => void,
    predicted: Prediction,
  ): Promise<TransportResult> {
    const before = this.#states.get(def.id)?.activeCueId ?? null;
    const matched = this.#waitFor(def.id, predicted);
    run();
    let id: string | null;
    if (await matched) id = predicted.cueId;
    else {
      // No matching report in time: trust what the engine reports if it changed, else predict.
      const now = this.#states.get(def.id)?.activeCueId ?? null;
      id = now !== before ? now : predicted.cueId;
    }
    const cue = id ? def.cues.find((c) => c.id === id) : undefined;
    return {
      cuelistId: def.id as Id<'Cuelist'>,
      activeCueId: (cue?.id ?? null) as Id<'Cue'> | null,
      activeCueNumber: cue?.number ?? null,
    };
  }

  /** Resolves true as soon as a `playback` event reports the predicted cue, false on timeout. */
  #waitFor(cuelistId: string, predicted: Prediction): Promise<boolean> {
    return new Promise((resolve) => {
      const check = (): void => {
        if ((this.#states.get(cuelistId)?.activeCueId ?? null) === predicted.cueId) done(true);
      };
      const done = (matched: boolean): void => {
        clearTimeout(timer);
        this.#waiters.delete(check);
        resolve(matched);
      };
      const timer = setTimeout(() => {
        done(false);
      }, TRANSPORT_WAIT_MS);
      this.#waiters.add(check);
    });
  }
}

/** Index the next GO fires: the first cue when idle, wrapping when the list wraps, else -1. */
export function nextIndexOf(def: ProgramCuelist, active: number): number {
  if (def.cues.length === 0) return -1;
  if (active < 0) return 0;
  if (active + 1 < def.cues.length) return active + 1;
  return def.wrap ? 0 : -1;
}
