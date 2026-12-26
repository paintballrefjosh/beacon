import { BeaconError, cueNumberToHundredths } from '@beacon/core';
import type {
  AttributeValues,
  Id,
  CuelistPlaybackState,
  CuelistRuntimeState,
  MastersEvent,
  PlaybackEvent,
  PlaybackState,
  ProgramCuelist,
  TempoEvent,
  TempoState,
} from '@beacon/core';
import type { Catalog } from '../catalog/catalog.js';
import type { EngineFacade } from '../engine/facade.js';
import type { EventBus } from '../events/bus.js';
import type { LiveState } from '../services.js';
import type { CompiledShow, ProgramService } from './program-service.js';
import type { ResumeState, ResumeStore } from './resume-store.js';

/** How long a transport command waits for the engine to report the new state. */
export const TRANSPORT_WAIT_MS = 60;

export interface TransportResult {
  cuelistId: Id<'Cuelist'>;
  activeCueId: Id<'Cue'> | null;
  activeCueNumber: string | null;
}

/** How long `tap` waits for the engine to report the tempo the tap produced. */
export const TAP_WAIT_MS = 100;
/** Tempo events are sent at most this often (unless the BPM changed). */
const TEMPO_EVENT_MS = 90;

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
 *
 * **Tempo** (SPEC §6). The global tempo lives in the engine. `setTempo` / `tap` drive it and save
 * the BPM in the open show's settings (`tempoBpm`); when a show is opened its BPM is sent to the
 * engine. The `playback` topic carries `{ type: 'tempo', tempo: { bpm, beatPhase } }` events:
 * on every change and with each engine report (at most 10 Hz).
 */
export class PlaybackService {
  readonly #engine: EngineFacade;
  readonly #program: ProgramService;
  readonly #bus: EventBus;
  readonly #live: LiveState;
  readonly #catalog: Catalog | undefined;
  readonly #resume: ResumeStore | undefined;
  readonly #now: () => number;
  /** The tempo as last reported by the engine. */
  #tempo: TempoState = { bpm: 120, beatPhase: 0 };
  #tempoSentAt = 0;
  #tempoSentJson = '';
  /** The show whose tempo the engine runs (see `#restoreTempo`). */
  #tempoShowId: string | null = null;
  readonly #states = new Map<string, CuelistRuntimeState>();
  /** Last published JSON per cuelist, to send only changes. */
  readonly #published = new Map<string, string>();
  #programVersion = 0;
  /** The show whose auto-play cuelists have been started (see `#autoPlay`). */
  #autoPlayShowId: string | null = null;
  #waiters = new Set<() => void>();
  #unsubscribers: (() => void)[] = [];

  constructor(options: {
    engine: EngineFacade;
    program: ProgramService;
    bus: EventBus;
    live: LiveState;
    /** Where the tempo is saved; without it the tempo is not persisted (unit tests). */
    catalog?: Catalog;
    /** Where the running cues are kept in case the server stops unexpectedly. */
    resume?: ResumeStore;
    now?: () => number;
  }) {
    this.#engine = options.engine;
    this.#program = options.program;
    this.#bus = options.bus;
    this.#live = options.live;
    this.#catalog = options.catalog;
    this.#resume = options.resume;
    this.#now = options.now ?? Date.now;
  }

  start(): void {
    this.#unsubscribers.push(
      this.#engine.onPlayback(({ states, programVersion, tempo }) => {
        this.#programVersion = programVersion;
        this.#tempo = tempo;
        for (const state of states) this.#states.set(state.cuelistId, state);
        this.#publish();
        this.#publishTempo(false);
        for (const wake of [...this.#waiters]) wake();
        this.#resume?.changed();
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
            by: event.by,
            direct: event.direct,
          },
        });
      }),
      this.#program.onLoaded((compiled) => {
        this.#restoreTempo(compiled);
        this.#startShow(compiled);
        // Lists that no longer exist drop out; the new program's names/numbers go out.
        const ids = new Set(this.#program.current()?.program.cuelists.map((l) => l.id));
        for (const id of [...this.#states.keys()]) if (!ids.has(id)) this.#states.delete(id);
        for (const id of [...this.#published.keys()]) if (!ids.has(id)) this.#published.delete(id);
        this.#publish();
        this.#resume?.changed();
      }),
    );
    this.#resume?.start(() => this.#resumeState());
  }

  /**
   * Each time a show has opened (at start-up or when another show is opened), run GO on every
   * cuelist set to auto play. When the server stopped unexpectedly a moment ago, put everything
   * back as it was instead. Later recompiles of the same show do nothing, and a compile that
   * failed does not count as opened.
   */
  #startShow(compiled: CompiledShow): void {
    if (compiled.error !== null) return;
    if (compiled.showId === null) {
      this.#autoPlayShowId = null;
      this.#resume?.take(null);
      return;
    }
    if (compiled.showId === this.#autoPlayShowId) return;
    this.#autoPlayShowId = compiled.showId;
    const last = this.#resume?.take(compiled.showId);
    if (last) {
      this.#restore(last, compiled);
      return;
    }
    for (const def of compiled.program.cuelists) {
      if (def.autoPlay && def.cues.length > 0) this.#engine.go(def.id);
    }
  }

  stop(): void {
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
    this.#resume?.stop();
  }

  /** The running cues and masters as they are now; null when no show is open. */
  #resumeState(): ResumeState | null {
    const compiled = this.#program.current();
    if (!compiled?.showId) return null;
    return {
      showId: compiled.showId,
      grandMaster: this.#live.grandMaster,
      blackout: this.#live.blackout,
      cuelists: compiled.program.cuelists.flatMap((def) => {
        const state = this.#states.get(def.id);
        if (!state) return [];
        const { activeCueId: cueId, activeCueIndex: cueIndex, master, paused } = state;
        return [{ cuelistId: def.id, cueId, cueIndex, master, paused }];
      }),
    };
  }

  /** Back to `last`: the masters first, then each cuelist straight on its cue, without fades. */
  #restore(last: ResumeState, compiled: CompiledShow): void {
    this.setGrandMaster(last.grandMaster);
    this.setBlackout(last.blackout);
    for (const { cuelistId, cueId, cueIndex, master, paused } of last.cuelists) {
      const def = compiled.program.cuelists.find((list) => list.id === cuelistId);
      if (!def) continue;
      this.#engine.setCuelistMaster(cuelistId, master);
      if (cueId === null || !def.cues.some((cue) => cue.id === cueId)) continue;
      this.#engine.restoreCuelist(cuelistId, cueId, cueIndex);
      // A follow or wait that was held must not run off by itself.
      if (paused) this.#engine.pause(cuelistId, true);
    }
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
      // While a cuelist releases it has no active cue, but its progress is the release fade's.
      progress: activeCue || st?.releasing ? (st?.progress ?? 1) : 1,
      pendingTriggerSec: activeCue ? (st?.pendingTriggerSec ?? null) : null,
      master: st?.master ?? def.masterLevel,
      releasing: st?.releasing ?? false,
      paused: st?.paused ?? false,
      leavingCueId: (st?.leavingCueId ?? null) as Id<'Cue'> | null,
      leavingFrom: st?.leavingCueId ? st.leavingFrom : 1,
    };
  }

  /** `GET /playback`. */
  snapshot(): PlaybackState {
    const compiled = this.#program.current();
    return {
      programVersion: compiled?.version ?? 0,
      grandMaster: this.#live.grandMaster,
      blackout: this.#live.blackout,
      tempo: this.tempo(),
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
      paused: state.paused,
      leavingCueId: state.leavingCueId,
      leavingFrom: state.leavingFrom,
      pendingTriggerSec: state.pendingTriggerSec,
      programVersion,
    };
  }

  // ---- tempo -------------------------------------------------------------------------------

  /** The global tempo now (BPM and the position in the beat). */
  tempo(): TempoState {
    const { bpm, beatPhase } = this.#engine.getTempo();
    return { bpm, beatPhase };
  }

  /** The `playback` event describing the tempo. */
  tempoEvent(): TempoEvent {
    return { type: 'tempo', tempo: this.tempo() };
  }

  /** Set the BPM, save it with the open show and publish it. Returns the BPM. */
  setTempo(bpm: number): number {
    // Load a pending program first: opening a show restores its saved tempo, which must not
    // overwrite the one being set.
    this.#program.ensureFresh();
    this.#engine.setTempo(bpm);
    this.#tempo = { ...this.#tempo, bpm };
    this.#persistTempo(bpm);
    this.#publishTempo(true);
    return bpm;
  }

  /** Register a tap; resolves to the BPM after it (the engine's average of the last taps). */
  async tap(): Promise<number> {
    this.#program.ensureFresh();
    const reported = new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, TAP_WAIT_MS);
      this.#waiters.add(done);
    });
    this.#engine.tap(this.#now());
    await reported;
    const { bpm } = this.#engine.getTempo();
    this.#tempo = { ...this.#tempo, bpm };
    this.#persistTempo(bpm);
    this.#publishTempo(true);
    return bpm;
  }

  #publishTempo(force: boolean): void {
    const at = Date.now();
    if (!force && at - this.#tempoSentAt < TEMPO_EVENT_MS) return;
    const event = this.tempoEvent();
    const json = JSON.stringify(event);
    if (json === this.#tempoSentJson) return;
    this.#tempoSentAt = at;
    this.#tempoSentJson = json;
    this.#bus.publish({ topic: 'playback', data: event });
  }

  /** Save the BPM in the open show (a no-op when no show is open). */
  #persistTempo(bpm: number): void {
    const showId = this.#program.ensureFresh()?.showId;
    if (!showId || !this.#catalog?.shows.exists(showId)) return;
    this.#catalog.shows.setTempo(showId, bpm);
  }

  /** When a different show becomes current, run the engine at that show's saved tempo. */
  #restoreTempo(compiled: CompiledShow): void {
    const showId = compiled.showId;
    if (!showId || showId === this.#tempoShowId || !this.#catalog) return;
    this.#tempoShowId = showId;
    const show = this.#catalog.shows.get(showId);
    if (!show) return;
    this.#engine.setTempo(show.settings.tempoBpm);
    this.#tempo = { ...this.#tempo, bpm: show.settings.tempoBpm };
    this.#publishTempo(true);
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
    this.#resume?.changed();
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

  /**
   * What the running cues give a fixture, before masters, effects and Live: what an effect in Live
   * swings around. A channel no cue sets is at its default.
   */
  cueValues(): (fixtureId: string) => AttributeValues {
    const compiled = this.#program.current();
    let levels: Map<number, number> | null = null;
    const read = (show: CompiledShow): Map<number, number> => {
      const out = new Map<number, { level: number; priority: number }>();
      const active = show.program.cuelists
        .map((def) => ({ def, cue: def.cues[this.#states.get(def.id)?.activeCueIndex ?? -1] }))
        .sort((a, b) => a.def.priority - b.def.priority);
      for (const { def, cue } of active) {
        cue?.slots.forEach((slot, i) => {
          const level = cue.values[i] ?? 0;
          const was = out.get(slot);
          const highest =
            was?.priority === def.priority &&
            def.intensityMerge === 'HTP' &&
            show.program.slots[slot]?.intensity === true;
          out.set(slot, {
            level: highest ? Math.max(was.level, level) : level,
            priority: def.priority,
          });
        });
      }
      return new Map([...out].map(([slot, { level }]) => [slot, level]));
    };
    return (fixtureId) => {
      if (!compiled) return {};
      levels ??= read(compiled);
      const out: AttributeValues = {};
      for (const slot of compiled.ctx.index.fixtureSlots(fixtureId)) {
        const def = compiled.program.slots[slot];
        if (def) out[def.attribute] = { kind: 'raw', value: levels.get(slot) ?? def.default };
      }
      return out;
    };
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
    // GO on a paused cuelist only resumes it: the cue stays.
    if (st?.paused) return { cueId: st.activeCueId };
    const active = st?.activeCueId ? def.cues.findIndex((c) => c.id === st.activeCueId) : -1;
    const next = nextIndexOf(def, active);
    return { cueId: next >= 0 ? (def.cues[next]?.id ?? null) : (def.cues[active]?.id ?? null) };
  }

  predictBack(def: ProgramCuelist): Prediction {
    const st = this.#states.get(def.id);
    const active = st?.activeCueId ? def.cues.findIndex((c) => c.id === st.activeCueId) : -1;
    if (active < 0) return { cueId: null };
    let target = active - 1;
    if (target < 0) {
      if (def.backFromFirst === 'release') return { cueId: null };
      target = def.backFromFirst === 'last' || def.wrap ? def.cues.length - 1 : active;
    }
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

  /**
   * Pause, resume or toggle a cuelist. Resolves to whether it is paused once the engine reports
   * it, or to the unchanged state when it does not change (nothing is moving, so nothing pauses).
   */
  async pause(def: ProgramCuelist, run: () => void, paused: boolean | undefined): Promise<boolean> {
    const was = this.#states.get(def.id)?.paused ?? false;
    const want = paused ?? !was;
    if (want === was) {
      run();
      return was;
    }
    const matched = this.#waitFor(def.id, null, () => this.#states.get(def.id)?.paused === want);
    run();
    await matched;
    return this.#states.get(def.id)?.paused ?? false;
  }

  /** Resolves true as soon as a `playback` event reports the predicted cue, false on timeout. */
  #waitFor(
    cuelistId: string,
    predicted: Prediction | null,
    matches?: () => boolean,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const check = (): void => {
        const hit = matches
          ? matches()
          : (this.#states.get(cuelistId)?.activeCueId ?? null) === predicted?.cueId;
        if (hit) done(true);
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
