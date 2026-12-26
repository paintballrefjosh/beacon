import { flattenOutputStatus } from '@beacon/core';
import type { ArtnetRouteTable } from './output-plan.js';
import type {
  ActorSummary,
  CuelistRuntimeState,
  EnttecOutputStatus,
  OutputConfig,
  OutputKind,
  OutputStatus,
  PlaybackProgram,
  ProgramCue,
  ProgramCuelist,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';
import { DMX_CHANNELS } from './facade.js';
import type {
  ArtnetRouter,
  EngineCueEvent,
  EngineFacade,
  EngineFacadeEvent,
  EngineInputInfo,
  EngineInputOptions,
  EnginePlaybackEvent,
  EngineStats,
  EngineTempo,
  EnttecInputBinding,
  SlotSnapshot,
} from './facade.js';
import { planOutputs } from './output-plan.js';

/** Runtime state of one cuelist in the fake engine. */
interface FakeList {
  def: ProgramCuelist;
  /** Index of the active cue, -1 when idle/released. */
  index: number;
  /** Activation order, for LTP between cuelists. */
  seq: number;
  master: number;
  /** Pause was pressed on a running cuelist (nothing fades here, so it only holds the flag). */
  paused: boolean;
  direct: boolean;
  /** Link loops taken per cue index. */
  loops: Map<number, number>;
}

const MAX_CASCADE = 64;

/**
 * In-memory stand-in for the real engine. It applies channel overrides, Grand Master and
 * blackout so the output monitor and tests see believable data, and records calls for assertions.
 *
 * Playback is simulated **instantly and without timing**: GO/back/jump put a cuelist on a cue
 * at once (fades, delays and wait times are ignored), `follow`/`wait` cues and `link`s run as
 * a chain at the same moment, cuelists merge by priority (HTP/LTP intensity), then masters,
 * programmer, parked values and Grand Master/Blackout apply, and `getUniverse` encodes the
 * result (virtual dimmer, invert, curves, 8/16/24 bit). `playback` and cue events are delivered
 * asynchronously (a microtask later), like the real engine's "next frame". This is enough to
 * test everything above the engine; the real engine has its own timing tests.
 */
export class FakeEngine implements EngineFacade {
  readonly #overrides = new Map<number, Map<number, number>>();
  readonly #startedAt = Date.now();
  #grandMaster = 1;
  #blackout = false;
  #changes = 0;

  /** Output configurations passed to `start` / `applyOutputConfig`, in order (for tests). */
  readonly appliedConfigs: OutputConfig[] = [];
  /** Set to make the next `applyOutputConfig` reject (for tests). */
  failNextApply: Error | null = null;
  /** Set to make the next `start` reject (for tests). */
  failNextStart: Error | null = null;
  started = false;
  stopped = false;
  readonly #listeners = new Set<(event: EngineFacadeEvent) => void>();

  // Playback simulation.
  #program: PlaybackProgram | null = null;
  #lists = new Map<string, FakeList>();
  #seq = 0;
  readonly #programmer = new Map<string, number>();
  readonly #parked = new Map<string, number>();
  #slotValues: Float32Array | null = null;
  readonly #playbackListeners = new Set<(event: EnginePlaybackEvent) => void>();
  readonly #cueListeners = new Set<(event: EngineCueEvent) => void>();
  #notifyScheduled = false;
  #programmerEffects: ProgramEffect[] = [];
  #bpm = 120;
  /** Wall-clock time (ms) of the beat the phase is measured from. */
  #beatAnchor = Date.now();
  #taps: number[] = [];
  #pendingCueEvents: EngineCueEvent[] = [];

  // External input and USB hardware (recorded for tests).

  /** Latest frame per `sourceId\0universe`, with the options it came with. */
  readonly inputs = new Map<
    string,
    { sourceId: string; universe: number; data: Uint8Array; opts: EngineInputOptions }
  >();
  /** Every `setInput` call in order (for tests). */
  readonly inputCalls: { sourceId: string; universe: number; opts: EngineInputOptions }[] = [];
  /** Every `clearInput` call, `sourceId` or `sourceId:universe` (for tests). */
  readonly clearInputCalls: string[] = [];
  /** Every `setEnttecInputs` call, in order (for tests). */
  readonly enttecInputCalls: EnttecInputBinding[][] = [];
  /** Every payload passed to `sendSinkCommand` (for tests). */
  readonly sinkCommands: unknown[] = [];
  /**
   * Answers sink commands like an engine worker with hardware would: called for each
   * `sendSinkCommand`; it may call `emitSinkMessage` (synchronously or later).
   */
  sinkCommandHandler: ((payload: unknown) => void) | undefined;
  /**
   * Overrides for `outputStatus()` by kind (for tests and demos): the fake engine sends nothing,
   * so by default it reports every configured kind as sending at the configured frame rate.
   */
  readonly outputOverrides = new Map<OutputKind, Partial<OutputStatus>>();
  /** Connection states by Enttec output id (default: connected). */
  readonly enttecOverrides = new Map<string, Partial<EnttecOutputStatus>>();
  readonly #sinkListeners = new Set<(payload: unknown) => void>();

  setInput(sourceId: string, universe: number, data: Uint8Array, opts: EngineInputOptions): void {
    this.inputCalls.push({ sourceId, universe, opts });
    this.inputs.set(`${sourceId}\0${universe}`, {
      sourceId,
      universe,
      data: data.slice(),
      opts,
    });
    this.#changes++;
  }

  clearInput(sourceId: string, universe?: number): void {
    this.clearInputCalls.push(universe === undefined ? sourceId : `${sourceId}:${universe}`);
    for (const [key, input] of this.inputs) {
      if (input.sourceId === sourceId && (universe === undefined || input.universe === universe)) {
        this.inputs.delete(key);
      }
    }
  }

  getInputUniverse(sourceId: string, universe: number): Uint8Array | null {
    const input = this.inputs.get(`${sourceId}\0${universe}`);
    if (!input) return null;
    const frame = new Uint8Array(DMX_CHANNELS);
    frame.set(input.data);
    return frame;
  }

  listInputs(): EngineInputInfo[] {
    return [...this.inputs.values()].map((i) => ({
      sourceId: i.sourceId,
      universe: i.universe,
      mode: i.opts.mode,
      priority: i.opts.priority ?? 100,
      length: i.data.length,
      ageMs: 0,
    }));
  }

  setEnttecInputs(inputs: readonly EnttecInputBinding[]): Promise<void> {
    this.enttecInputCalls.push(inputs.map((i) => ({ ...i })));
    return Promise.resolve();
  }

  enttecStatus(): EnttecOutputStatus[] {
    const config = this.appliedConfigs[this.appliedConfigs.length - 1];
    if (!config) return [];
    return planOutputs(config).enttec.map((plan) => ({
      id: plan.id,
      universe: plan.universe,
      connected: true,
      path: plan.path ?? '/dev/fake-enttec',
      serialNumber: plan.serialNumber ?? null,
      error: null,
      ...this.enttecOverrides.get(plan.id),
    }));
  }

  outputStatus(): OutputStatus[] {
    const config = this.appliedConfigs[this.appliedConfigs.length - 1];
    if (!config) return [];
    const plan = planOutputs(config);
    const frames = config.frameRateHz;
    const network = (kind: 'artnet' | 'sacn'): OutputStatus | null => {
      const transports = plan.transports.filter((transport) => transport.protocol === kind);
      if (transports.length === 0) return null;
      const routes = transports.reduce((sum, transport) => sum + transport.routes.length, 0);
      return {
        kind,
        count: transports.length,
        state: 'sending',
        fps: frames,
        pps: frames * routes,
        error: null,
      };
    };
    const widgets = this.enttecStatus();
    const usb: OutputStatus | null =
      widgets.length === 0
        ? null
        : {
            kind: 'usb',
            count: widgets.length,
            ...(widgets.every((widget) => widget.connected)
              ? { state: 'sending' as const, error: null }
              : {
                  state: 'error' as const,
                  error: widgets.find((widget) => widget.error)?.error ?? 'Not connected',
                }),
            fps: null,
            pps: null,
          };
    return [usb, network('artnet'), network('sacn')]
      .filter((status): status is OutputStatus => status !== null)
      .map((status) => ({ ...status, ...this.outputOverrides.get(status.kind) }));
  }

  sendSinkCommand(payload: unknown): void {
    this.sinkCommands.push(payload);
    this.sinkCommandHandler?.(payload);
  }

  onSinkMessage(listener: (payload: unknown) => void): () => void {
    this.#sinkListeners.add(listener);
    return () => {
      this.#sinkListeners.delete(listener);
    };
  }

  /** Deliver a sink message to the server (for tests): `enttec-input`, `enttec-rdm-reply`, ... */
  emitSinkMessage(payload: unknown): void {
    for (const listener of [...this.#sinkListeners]) listener(payload);
  }

  /** Programs passed to `loadProgram`, in order (for tests). */
  readonly loadedPrograms: PlaybackProgram[] = [];
  /** Every playback call, e.g. `go:<cuelistId>` (for tests). */
  readonly playbackCalls: string[] = [];
  /** Every `setProgrammerEffects` call, in order (for tests). */
  readonly programmerEffectCalls: ProgramEffect[][] = [];
  /** Every tempo call, `set:<bpm>` or `tap:<at>`, in order (for tests). */
  readonly tempoCalls: string[] = [];
  /** Every `setProgrammer` / `clearProgrammer` call (for tests: blind edits must add none). */
  readonly programmerCalls: { kind: 'set' | 'clear'; slots: number; fadeSec: number }[] = [];

  /** The Art-Net routing in effect, as the real engine would hand it to its sinks (for tests). */
  artnetRoutes: ArtnetRouteTable = {};
  #artnetRouter: ArtnetRouter | null = null;

  setArtnetRouter(router: ArtnetRouter): void {
    this.#artnetRouter = router;
    this.refreshArtnetRoutes();
  }

  refreshArtnetRoutes(): void {
    const config = this.appliedConfigs.at(-1);
    if (config && this.#artnetRouter) this.artnetRoutes = this.#artnetRouter(config);
  }

  start(outputs: OutputConfig): Promise<void> {
    if (this.failNextStart) {
      const error = this.failNextStart;
      this.failNextStart = null;
      return Promise.reject(error);
    }
    this.started = true;
    this.appliedConfigs.push(outputs);
    this.refreshArtnetRoutes();
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopped = true;
    return Promise.resolve();
  }

  applyOutputConfig(outputs: OutputConfig): Promise<void> {
    if (this.failNextApply) {
      const error = this.failNextApply;
      this.failNextApply = null;
      return Promise.reject(error);
    }
    this.appliedConfigs.push(outputs);
    this.refreshArtnetRoutes();
    return Promise.resolve();
  }

  onEvent(listener: (event: EngineFacadeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Deliver an engine event to the server (for tests). */
  emitEvent(event: EngineFacadeEvent): void {
    for (const listener of [...this.#listeners]) listener(event);
  }

  /** Every `setChannel` call, in order (for tests). */
  readonly channelCalls: { universe: number; channel: number; value: number | null }[] = [];

  setChannel(universe: number, channel: number, value: number | null): void {
    this.channelCalls.push({ universe, channel, value });
    this.#changes++;
    let channels = this.#overrides.get(universe);
    if (value === null) {
      channels?.delete(channel);
      if (channels?.size === 0) this.#overrides.delete(universe);
      return;
    }
    if (!channels) {
      channels = new Map();
      this.#overrides.set(universe, channels);
    }
    channels.set(channel, value);
  }

  setGrandMaster(level: number): void {
    this.#grandMaster = level;
    this.#changes++;
    this.#recompute();
  }

  setBlackout(on: boolean): void {
    this.#blackout = on;
    this.#changes++;
    this.#recompute();
  }

  stats(): EngineStats {
    let overrides = 0;
    for (const channels of this.#overrides.values()) overrides += channels.size;
    return {
      engine: 'fake',
      running: true,
      uptimeMs: Date.now() - this.#startedAt,
      grandMaster: this.#grandMaster,
      blackout: this.#blackout,
      channelOverrides: overrides,
      changes: this.#changes,
      ...flattenOutputStatus(this.outputStatus()),
    };
  }

  getUniverse(universe: number): Uint8Array {
    const frame = new Uint8Array(DMX_CHANNELS);
    this.#encode(universe, frame);
    const channels = this.#overrides.get(universe);
    if (!channels) return frame;
    // Channel tests bypass the masters, like the real engine's test layer.
    for (const [channel, value] of channels) frame[channel - 1] = value;
    return frame;
  }

  // ---- playback simulation -----------------------------------------------------------------

  loadProgram(program: PlaybackProgram): void {
    this.playbackCalls.push(`load:${program.version}`);
    this.loadedPrograms.push(program);
    const previous = this.#lists;
    const keys = new Set(program.slots.map((slot) => slot.key));
    this.#program = program;
    this.#lists = new Map();
    for (const def of program.cuelists) {
      const before = previous.get(def.id);
      let index = -1;
      if (before && before.index >= 0) {
        const activeId = before.def.cues[before.index]?.id;
        index = def.cues.findIndex((c) => c.id === activeId);
        if (index < 0) index = Math.min(before.index, def.cues.length - 1);
      }
      this.#lists.set(def.id, {
        def,
        index,
        seq: before?.seq ?? 0,
        master: before?.master ?? def.masterLevel,
        paused: false,
        direct: false,
        loops: new Map(),
      });
    }
    for (const map of [this.#programmer, this.#parked]) {
      for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
    }
    this.#slotValues = new Float32Array(program.slots.length);
    this.#finish();
  }

  go(cuelistId: string, by?: ActorSummary): void {
    this.playbackCalls.push(`go:${cuelistId}`);
    const list = this.#lists.get(cuelistId);
    if (!list) return;
    if (list.paused) {
      list.paused = false; // GO on a paused cuelist resumes it
      this.#finish();
      return;
    }
    const next = list.index < 0 ? 0 : list.index + 1;
    if (next >= list.def.cues.length) {
      if (!list.def.wrap || list.def.cues.length === 0) return;
      this.#enter(list, 0, by);
    } else this.#enter(list, next, by);
    this.#finish();
  }

  back(cuelistId: string, by?: ActorSummary): void {
    this.playbackCalls.push(`back:${cuelistId}`);
    const list = this.#lists.get(cuelistId);
    if (!list || list.def.cues.length === 0) return;
    let target = list.index - 1;
    if (target < 0) {
      if (list.def.backFromFirst === 'release') {
        this.#releaseList(list, by);
        this.#finish();
        return;
      }
      if (list.def.backFromFirst !== 'last' && !list.def.wrap) return;
      target = list.def.cues.length - 1;
    }
    this.#enter(list, target, by, true);
    this.#finish();
  }

  /** The fake engine has no fades; it only flips the flag of a cuelist that is running. */
  pause(cuelistId: string, paused?: boolean): void {
    this.playbackCalls.push(`pause:${cuelistId}${paused === undefined ? '' : `:${paused}`}`);
    const list = this.#lists.get(cuelistId);
    if (!list) return;
    const want = paused ?? !list.paused;
    if (want && list.index < 0) return;
    list.paused = want;
    this.#finish();
  }

  jump(cuelistId: string, cueIndex: number, by?: ActorSummary, direct = true): void {
    this.playbackCalls.push(`jump:${cuelistId}:${cueIndex}`);
    const list = this.#lists.get(cuelistId);
    if (!list || cueIndex < 0 || cueIndex >= list.def.cues.length) return;
    this.#enter(list, cueIndex, by, direct);
    this.#finish();
  }

  restoreCuelist(cuelistId: string, cueId: string, cueIndex: number): void {
    this.playbackCalls.push(`restore:${cuelistId}:${cueId}`);
    const list = this.#lists.get(cuelistId);
    if (!list) return;
    const found = list.def.cues.findIndex((cue) => cue.id === cueId);
    this.#enter(list, found >= 0 ? found : cueIndex);
    this.#finish();
  }

  release(cuelistId: string, _timeSec?: number, by?: ActorSummary): void {
    this.playbackCalls.push(`release:${cuelistId}`);
    const list = this.#lists.get(cuelistId);
    if (list) this.#releaseList(list, by);
    this.#finish();
  }

  releaseAll(_timeSec?: number, by?: ActorSummary): void {
    this.playbackCalls.push('releaseAll');
    for (const list of this.#lists.values()) this.#releaseList(list, by);
    this.#finish();
  }

  setCuelistMaster(cuelistId: string, level: number): void {
    this.playbackCalls.push(`master:${cuelistId}:${level}`);
    const list = this.#lists.get(cuelistId);
    if (list) list.master = level;
    this.#finish();
  }

  setProgrammer(values: SlotValues, fadeSec = 0): void {
    this.programmerCalls.push({ kind: 'set', slots: values.slots.length, fadeSec });
    this.#store(this.#programmer, values);
    this.#finish();
  }

  clearProgrammer(fadeSec = 0): void {
    this.programmerCalls.push({ kind: 'clear', slots: 0, fadeSec });
    this.#programmer.clear();
    this.#finish();
  }

  setParked(values: SlotValues): void {
    this.playbackCalls.push('parked');
    this.#parked.clear();
    this.#store(this.#parked, values);
    this.#finish();
  }

  setProgrammerEffects(effects: readonly ProgramEffect[]): void {
    this.programmerEffectCalls.push([...effects]);
    this.#programmerEffects = [...effects];
    this.#notify();
  }

  /** The programmer effects last set (for tests). */
  get programmerEffects(): readonly ProgramEffect[] {
    return this.#programmerEffects;
  }

  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm < 1 || bpm > 999) {
      throw new RangeError('bpm must be in 1..999');
    }
    this.tempoCalls.push(`set:${bpm}`);
    this.#bpm = bpm;
    this.#notify();
  }

  /** Same tap rules as the real engine: mean interval of the last 8 taps, a gap over 3 s restarts. */
  tap(at: number = Date.now()): void {
    this.tempoCalls.push(`tap:${at}`);
    const last = this.#taps[this.#taps.length - 1];
    if (last !== undefined && at - last > 3000) this.#taps = [];
    this.#taps.push(at);
    if (this.#taps.length > 8) this.#taps.shift();
    const first = this.#taps[0] as number;
    if (this.#taps.length >= 2 && at > first) {
      const bpm = (60000 * (this.#taps.length - 1)) / (at - first);
      this.#bpm = Math.min(999, Math.max(1, bpm));
    }
    this.#beatAnchor = at;
    this.#notify();
  }

  getTempo(): EngineTempo {
    const beat = 60000 / this.#bpm;
    const phase = ((((Date.now() - this.#beatAnchor) / beat) % 1) + 1) % 1;
    return { bpm: this.#bpm, beatPhase: phase };
  }

  getSlotValues(): SlotSnapshot | null {
    if (!this.#program || !this.#slotValues) return null;
    return { values: this.#slotValues, programVersion: this.#program.version };
  }

  readPreMasterValues(): Promise<SlotSnapshot | null> {
    const program = this.#program;
    if (!program) return Promise.resolve(null);
    const values = new Float32Array(program.slots.length);
    this.#merge(values, false);
    return Promise.resolve({ values, programVersion: program.version });
  }

  onPlayback(listener: (event: EnginePlaybackEvent) => void): () => void {
    this.#playbackListeners.add(listener);
    return () => {
      this.#playbackListeners.delete(listener);
    };
  }

  onCueEvent(listener: (event: EngineCueEvent) => void): () => void {
    this.#cueListeners.add(listener);
    return () => {
      this.#cueListeners.delete(listener);
    };
  }

  /** The runtime state of every cuelist, as the real engine would report it. */
  playbackStates(): CuelistRuntimeState[] {
    return [...this.#lists.values()].map((list) => this.#state(list));
  }

  // ---- internals ---------------------------------------------------------------------------

  #store(map: Map<string, number>, values: SlotValues): void {
    const slots = this.#program?.slots;
    if (!slots) return;
    for (let k = 0; k < values.slots.length; k++) {
      const slot = slots[values.slots[k] as number];
      if (slot) map.set(slot.key, values.values[k] as number);
    }
  }

  #activeCueId(list: FakeList): string | null {
    return list.index >= 0 ? (list.def.cues[list.index]?.id ?? null) : null;
  }

  #releaseList(list: FakeList, by?: ActorSummary): void {
    if (list.index < 0) return;
    const cue = list.def.cues[list.index];
    list.index = -1;
    list.paused = false;
    if (cue) this.#pendingCueEvents.push(this.#cueEvent('released', list, cue, by ?? null));
  }

  #state(list: FakeList): CuelistRuntimeState {
    const { cues } = list.def;
    let next = list.index + 1;
    if (next >= cues.length) next = list.def.wrap && cues.length > 0 ? 0 : -1;
    return {
      cuelistId: list.def.id,
      activeCueIndex: list.index,
      activeCueId: this.#activeCueId(list),
      nextCueIndex: next,
      progress: 1,
      pendingTriggerSec: null,
      master: list.master,
      releasing: false,
      paused: list.paused,
      leavingCueIndex: -1,
      leavingCueId: null,
      leavingFrom: 1,
    };
  }

  #cueEvent(
    kind: EngineCueEvent['kind'],
    list: FakeList,
    cue: ProgramCue,
    by: ActorSummary | null,
  ): EngineCueEvent {
    return { kind, cuelistId: list.def.id, cueId: cue.id, at: Date.now(), by, direct: list.direct };
  }

  /** Put a list on a cue, then run follow/wait chains and links instantly. */
  #enter(list: FakeList, start: number, startedBy?: ActorSummary, direct = false): void {
    let index = start;
    let by = startedBy ?? null;
    list.direct = direct;
    list.paused = false;
    for (let step = 0; step < MAX_CASCADE; step++) {
      list.index = index;
      list.seq = ++this.#seq;
      const cue = list.def.cues[index];
      if (!cue) return;
      this.#pendingCueEvents.push(this.#cueEvent('started', list, cue, by));
      this.#pendingCueEvents.push(this.#cueEvent('completed', list, cue, by));
      by = null; // what follows starts by itself
      list.direct = false;
      if (cue.link) {
        const taken = list.loops.get(index) ?? 0;
        if (cue.link.loopCount === null || taken < cue.link.loopCount) {
          list.loops.set(index, taken + 1);
          index = cue.link.cueIndex;
          continue;
        }
        list.loops.delete(index);
      }
      const next = list.def.cues[index + 1];
      if (next && next.trigger.kind !== 'go') {
        index += 1;
        continue;
      }
      return;
    }
  }

  #finish(): void {
    this.#recompute();
    this.#notify();
  }

  #notify(): void {
    if (this.#notifyScheduled) return;
    this.#notifyScheduled = true;
    queueMicrotask(() => {
      this.#notifyScheduled = false;
      const events = this.#pendingCueEvents;
      this.#pendingCueEvents = [];
      const program = this.#program;
      const states = program ? this.playbackStates() : [];
      const tempo = this.getTempo();
      for (const listener of [...this.#playbackListeners]) {
        listener({ states, programVersion: program?.version ?? 0, tempo });
      }
      for (const event of events) for (const listener of [...this.#cueListeners]) listener(event);
    });
  }

  #recompute(): void {
    if (this.#slotValues) this.#merge(this.#slotValues, true);
  }

  /** Merge cuelists, programmer and parked values (and, with `masters`, the masters). */
  #merge(out: Float32Array, masters: boolean): void {
    const program = this.#program;
    if (!program) return;
    const { slots } = program;
    for (let i = 0; i < slots.length; i++) out[i] = (slots[i] as (typeof slots)[number]).default;
    const claimed = new Uint8Array(slots.length);
    const active = [...this.#lists.values()]
      .filter((l) => l.index >= 0)
      .sort((a, b) => a.def.priority - b.def.priority || a.seq - b.seq);
    for (const list of active) {
      const cue = list.def.cues[list.index];
      if (!cue) continue;
      for (let k = 0; k < cue.slots.length; k++) {
        const s = cue.slots[k] as number;
        const slot = slots[s];
        if (!slot) continue;
        let v = cue.values[k] as number;
        if (slot.intensity) {
          if (masters) v *= list.master;
          if (list.def.intensityMerge === 'HTP' && claimed[s] === 1) {
            v = Math.max(out[s] as number, v);
          }
        }
        out[s] = v;
        claimed[s] = 1;
      }
    }
    const index = new Map(slots.map((slot, i) => [slot.key, i]));
    for (const map of [this.#programmer, this.#parked]) {
      for (const [key, value] of map) {
        const i = index.get(key);
        if (i !== undefined) out[i] = value;
      }
    }
    if (!masters) return;
    const gm = this.#blackout ? 0 : this.#grandMaster;
    for (let i = 0; i < slots.length; i++) {
      if ((slots[i] as (typeof slots)[number]).intensity) out[i] = (out[i] as number) * gm;
    }
  }

  /** Encode the slot values of one universe into `frame` (virtual dimmer, invert, curve). */
  #encode(universe: number, frame: Uint8Array): void {
    const program = this.#program;
    const values = this.#slotValues;
    if (!program || !values) return;
    const { slots } = program;
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i] as (typeof slots)[number];
      if (slot.universe !== universe) continue;
      let v = values[i] as number;
      if (slot.scaledBy >= 0) v *= values[slot.scaledBy] as number;
      if (slot.invert) v = 1 - v;
      if (slot.intensity) {
        if (slot.curve === 1) v = v * v;
        else if (slot.curve === 2) v = v * v * (3 - 2 * v);
      }
      const max = 2 ** slot.resolution - 1;
      let n = Math.round(Math.min(1, Math.max(0, v)) * max);
      for (let b = slot.resolution / 8 - 1; b >= 0; b--) {
        const address = slot.address + b;
        if (address >= 1 && address <= DMX_CHANNELS) frame[address - 1] = n & 255;
        n = Math.floor(n / 256);
      }
    }
  }
}
