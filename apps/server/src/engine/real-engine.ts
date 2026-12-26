import { BeaconError, flattenOutputStatus } from '@beacon/core';
import type {
  ActorSummary,
  CuelistRuntimeState,
  EnttecOutputStatus,
  OutputConfig,
  OutputStatus,
  PlaybackProgram,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';
import { EngineHost } from '@beacon/engine';
import type { EngineConfig } from '@beacon/engine';
import { DMX_CHANNELS } from './facade.js';
import type {
  EngineCueEvent,
  EngineFacade,
  EngineFacadeEvent,
  EngineInputInfo,
  EngineInputOptions,
  ArtnetRouter,
  EnginePlaybackEvent,
  EngineStats,
  EngineTempo,
  EnttecInputBinding,
  SlotSnapshot,
} from './facade.js';
import { outputUniverseCount, planOutputs } from './output-plan.js';
import { transportStatus, usbStatus } from './output-status.js';
import type { TransportReading } from './output-status.js';
import type { ArtnetRouteTable } from './output-plan.js';
import type { ArtnetRoutesCommand, OutputStatsMessage, TaggedEnttecMessage } from './sinks.js';

/**
 * The sink module the engine worker loads: `sinks.ts` next to this file in source mode (Vitest,
 * tsx, `--conditions=@beacon/source`), `sinks.js` in the built server.
 */
export const SINK_MODULE_URL = new URL(
  import.meta.url.endsWith('.ts') ? './sinks.ts' : './sinks.js',
  import.meta.url,
);

export interface RealEngineOptions {
  /** Override the sink module (tests). Default {@link SINK_MODULE_URL}. */
  sinkModule?: string | URL;
  /** Extra `EngineHost` settings (e.g. `watchdogTimeoutMs`). */
  hostOptions?: Omit<
    EngineConfig,
    'universeCount' | 'frameRateHz' | 'sinkModule' | 'sinkConfig' | 'syntheticLoad'
  >;
}

/** One running `EngineHost` and the bookkeeping that belongs to it. */
interface Running {
  host: EngineHost;
  universeCount: number;
  /**
   * The host's sink configuration. `EngineHost` keeps this object and hands it to every worker it
   * spawns, so updating `artnetRoutes` here also covers a restart after a crash.
   */
  sinkConfig: { artnetRoutes: ArtnetRouteTable };
  /** The two latest `output-stats` per transport index, reported by this host's sinks. */
  outputs: Map<number, TransportReading>;
  /** Program version of this host's current slot buffer (from its `slotBuffer` event). */
  slotVersion: number;
  /** Latest `enttec-status` per Enttec output id, reported by this host's sinks. */
  enttec: Map<string, TaggedEnttecMessage & { kind: 'enttec-status' }>;
  detach(): void;
}

/** The latest frame of one external source universe, kept to replay into a replacement host. */
interface InputMirror {
  sourceId: string;
  universe: number;
  data: Uint8Array;
  opts: EngineInputOptions;
  /** `Date.now()` of the frame. */
  at: number;
}

const DEFAULT_INPUT_TIMEOUT_MS = 5000;

function isEnttecStatus(
  payload: unknown,
): payload is TaggedEnttecMessage & { kind: 'enttec-status' } {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { kind?: unknown }).kind === 'enttec-status' &&
    typeof (payload as { outputId?: unknown }).outputId === 'string'
  );
}

function isOutputStats(payload: unknown): payload is OutputStatsMessage {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { kind?: unknown }).kind === 'output-stats'
  );
}

/**
 * {@link EngineFacade} over `@beacon/engine`'s `EngineHost`, wired to the sACN / Art-Net sinks
 * of {@link SINK_MODULE_URL}.
 *
 * Reconfiguring (`applyOutputConfig`) is make-before-break: a new `EngineHost` is started with
 * the new sinks, the facade switches to it, and only then is the old host stopped (which sends
 * sACN stream-terminated packets for its universes). There is therefore no output gap. For a
 * moment both hosts send the same values (two sACN sources with different CIDs, or duplicate
 * Art-Net packets), which receivers merge harmlessly; and if the new configuration cannot be
 * started (a socket will not bind, ...) the old host simply keeps running. Control state
 * (test channels, Grand Master, Blackout) is mirrored here and replayed into each new host.
 * A new host is needed anyway because the universe count and frame rate of an `EngineHost` are
 * fixed at construction.
 */
export class RealEngine implements EngineFacade {
  readonly #sinkModule: string | URL;
  readonly #hostOptions: NonNullable<RealEngineOptions['hostOptions']>;
  readonly #listeners = new Set<(event: EngineFacadeEvent) => void>();
  readonly #playbackListeners = new Set<(event: EnginePlaybackEvent) => void>();
  readonly #cueListeners = new Set<(event: EngineCueEvent) => void>();
  readonly #sinkListeners = new Set<(payload: unknown) => void>();

  // Mirrored control state.
  readonly #channels = new Map<number, number>();
  #grandMaster = 1;
  #blackout = false;
  #program: PlaybackProgram | null = null;
  readonly #masters = new Map<string, number>();
  /** Programmer and parked values by slot KEY, so they survive program reloads unchanged. */
  readonly #programmer = new Map<string, number>();
  #parked = new Map<string, number>();
  /** Programmer effects (compiled against the current program; the server re-sends on load). */
  #programmerEffects: readonly ProgramEffect[] = [];
  /** The global tempo, as set and as last reported (handed to a replacement host). */
  #tempo: EngineTempo = { bpm: 120, beatPhase: 0 };
  /** Last cuelist states the current host reported (handed to a replacement host). */
  #states: CuelistRuntimeState[] = [];
  /** External input frames by `sourceId\0universe` (replayed into a replacement host). */
  readonly #inputs = new Map<string, InputMirror>();
  /** Which Enttec widgets also read input (handed to the sinks as part of their config). */
  #enttecInputs: EnttecInputBinding[] = [];
  #artnetRouter: ArtnetRouter | null = null;

  #running: Running | null = null;
  #config: OutputConfig | null = null;
  #started = false;
  #startError: string | null = null;
  /** Serialises start / apply / stop. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RealEngineOptions = {}) {
    this.#sinkModule = options.sinkModule ?? SINK_MODULE_URL;
    this.#hostOptions = options.hostOptions ?? {};
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  start(outputs: OutputConfig): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#started) return;
      this.#started = true;
      this.#config = outputs;
      try {
        await this.#switchTo(outputs);
        this.#startError = null;
      } catch (error) {
        this.#startError = errorText(error);
        throw error;
      }
    });
  }

  stop(): Promise<void> {
    return this.#enqueue(async () => {
      this.#started = false;
      const running = this.#running;
      this.#running = null;
      running?.detach();
      await running?.host.stop();
    });
  }

  applyOutputConfig(outputs: OutputConfig): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#started) {
        this.#config = outputs;
        return;
      }
      try {
        await this.#switchTo(outputs);
      } catch (error) {
        throw BeaconError.conflict(`Could not apply the output configuration: ${errorText(error)}`);
      }
      this.#config = outputs;
      this.#startError = null;
      // Discovery may have moved on while the new host started.
      this.refreshArtnetRoutes();
    });
  }

  setArtnetRouter(router: ArtnetRouter): void {
    this.#artnetRouter = router;
    this.refreshArtnetRoutes();
  }

  /**
   * Ask the router again and hand the running sinks the new Art-Net destinations. The sinks take
   * them between two frames: output does not restart.
   */
  refreshArtnetRoutes(): void {
    const running = this.#running;
    if (!running || !this.#config || !this.#artnetRouter) return;
    const routes = this.#artnetRouter(this.#config);
    if (JSON.stringify(routes) === JSON.stringify(running.sinkConfig.artnetRoutes)) return;
    running.sinkConfig.artnetRoutes = routes;
    this.#sendArtnetRoutes(running);
  }

  #sendArtnetRoutes(running: Running): void {
    const command: ArtnetRoutesCommand = {
      kind: 'artnet-routes',
      routes: running.sinkConfig.artnetRoutes,
    };
    running.host.sendSinkCommand(command);
  }

  onEvent(listener: (event: EngineFacadeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // ---- control -----------------------------------------------------------------------------

  setChannel(universe: number, channel: number, value: number | null): void {
    const count = this.#universeCount();
    if (!Number.isInteger(universe) || universe < 1 || universe > count) {
      throw BeaconError.validation(
        `Universe ${universe} is not available: the engine runs universes 1 to ${count}`,
      );
    }
    const key = (universe - 1) * DMX_CHANNELS + (channel - 1);
    if (value === null) this.#channels.delete(key);
    else this.#channels.set(key, value);
    this.#running?.host.setChannel(universe, channel, value);
  }

  setGrandMaster(level: number): void {
    this.#grandMaster = level;
    this.#running?.host.setGrandMaster(level);
  }

  setBlackout(on: boolean): void {
    this.#blackout = on;
    this.#running?.host.setBlackout(on);
  }

  // ---- external input and USB hardware ----------------------------------------------------

  setInput(sourceId: string, universe: number, data: Uint8Array, opts: EngineInputOptions): void {
    const running = this.#running;
    if (!running || universe > running.universeCount) {
      throw BeaconError.validation(
        `Universe ${universe} is not available: the engine runs universes 1 to ${this.#universeCount()}`,
      );
    }
    const copy = data.slice();
    this.#inputs.set(`${sourceId}\0${universe}`, {
      sourceId,
      universe,
      data: copy,
      opts,
      at: Date.now(),
    });
    running.host.setInput(sourceId, universe, copy, opts);
  }

  clearInput(sourceId: string, universe?: number): void {
    for (const [key, mirror] of this.#inputs) {
      if (
        mirror.sourceId === sourceId &&
        (universe === undefined || mirror.universe === universe)
      ) {
        this.#inputs.delete(key);
      }
    }
    this.#running?.host.clearInput(sourceId, universe);
  }

  getInputUniverse(sourceId: string, universe: number): Uint8Array | null {
    const view = this.#running?.host.getInputUniverse(sourceId, universe);
    return view ? view.slice() : null;
  }

  listInputs(): EngineInputInfo[] {
    return this.#running?.host.listInputs() ?? [];
  }

  setEnttecInputs(inputs: readonly EnttecInputBinding[]): Promise<void> {
    return this.#enqueue(async () => {
      const next = inputs.map((i) => ({ outputId: i.outputId, universe: i.universe }));
      const same = JSON.stringify(next) === JSON.stringify(this.#enttecInputs);
      this.#enttecInputs = next;
      if (same || !this.#started || !this.#config) return;
      // The widgets are owned by the engine worker: a new host starts them with the new config.
      try {
        await this.#switchTo(this.#config);
      } catch (error) {
        throw BeaconError.conflict(`Could not apply the Enttec inputs: ${errorText(error)}`);
      }
    });
  }

  enttecStatus(): EnttecOutputStatus[] {
    const config = this.#config;
    if (!config) return [];
    const reported = this.#running?.enttec;
    return planOutputs(config, { universeCount: this.#universeCount() }).enttec.map((plan) => {
      const message = reported?.get(plan.id);
      return {
        id: plan.id,
        universe: plan.universe,
        connected: message?.connected ?? false,
        path: message?.path ?? null,
        serialNumber: message?.serialNumber ?? plan.serialNumber ?? null,
        error: message?.error ?? null,
      };
    });
  }

  sendSinkCommand(payload: unknown): void {
    this.#running?.host.sendSinkCommand(payload);
  }

  onSinkMessage(listener: (payload: unknown) => void): () => void {
    this.#sinkListeners.add(listener);
    return () => {
      this.#sinkListeners.delete(listener);
    };
  }

  // ---- playback ----------------------------------------------------------------------------

  loadProgram(program: PlaybackProgram): void {
    this.#program = program;
    const keys = new Set(program.slots.map((slot) => slot.key));
    for (const map of [this.#programmer, this.#parked]) {
      for (const key of [...map.keys()]) if (!keys.has(key)) map.delete(key);
    }
    this.#running?.host.loadProgram(program);
  }

  go(cuelistId: string, by?: ActorSummary): void {
    this.#running?.host.go(cuelistId, by);
  }

  back(cuelistId: string, by?: ActorSummary): void {
    this.#running?.host.back(cuelistId, by);
  }

  pause(cuelistId: string, paused?: boolean): void {
    this.#running?.host.pause(cuelistId, paused);
  }

  jump(cuelistId: string, cueIndex: number, by?: ActorSummary, direct?: boolean): void {
    this.#running?.host.jump(cuelistId, cueIndex, by, direct);
  }

  restoreCuelist(cuelistId: string, cueId: string, cueIndex: number): void {
    this.#running?.host.restoreCuelist(cuelistId, cueId, cueIndex);
  }

  release(cuelistId: string, timeSec?: number, by?: ActorSummary): void {
    this.#running?.host.release(cuelistId, timeSec, by);
  }

  releaseAll(timeSec?: number, by?: ActorSummary): void {
    this.#running?.host.releaseAll(timeSec, by);
  }

  setCuelistMaster(cuelistId: string, level: number): void {
    this.#masters.set(cuelistId, level);
    this.#running?.host.setCuelistMaster(cuelistId, level);
  }

  setProgrammer(values: SlotValues, fadeSec = 0): void {
    this.#store(this.#programmer, values);
    this.#running?.host.setProgrammer(values, fadeSec);
  }

  clearProgrammer(fadeSec = 0): void {
    this.#programmer.clear();
    this.#running?.host.clearProgrammer(fadeSec);
  }

  setParked(values: SlotValues): void {
    this.#parked = new Map();
    this.#store(this.#parked, values);
    this.#running?.host.setParked(values);
  }

  setProgrammerEffects(effects: readonly ProgramEffect[]): void {
    this.#programmerEffects = [...effects];
    this.#running?.host.setProgrammerEffects(effects);
  }

  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm < 1 || bpm > 999) {
      throw BeaconError.validation('bpm must be between 1 and 999');
    }
    this.#tempo = { ...this.#tempo, bpm };
    this.#running?.host.setTempo(bpm);
  }

  tap(at: number = Date.now()): void {
    this.#running?.host.tap(at);
  }

  getTempo(): EngineTempo {
    return this.#running ? this.#running.host.getTempo() : { ...this.#tempo };
  }

  getSlotValues(): SlotSnapshot | null {
    const running = this.#running;
    const values = running?.host.getSlotValues();
    return running && values ? { values, programVersion: running.slotVersion } : null;
  }

  async readPreMasterValues(): Promise<SlotSnapshot | null> {
    return (await this.#running?.host.readPreMasterValues()) ?? null;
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

  #store(map: Map<string, number>, values: SlotValues): void {
    const slots = this.#program?.slots;
    if (!slots) return;
    for (let k = 0; k < values.slots.length; k++) {
      const slot = slots[values.slots[k] as number];
      if (slot) map.set(slot.key, values.values[k] as number);
    }
  }

  /** The mirrored programmer/parked values as slot indexes of the current program. */
  #slotValuesOf(map: ReadonlyMap<string, number>): SlotValues | null {
    const program = this.#program;
    if (!program || map.size === 0) return null;
    const index = new Map(program.slots.map((slot, i) => [slot.key, i]));
    const slots: number[] = [];
    const values: number[] = [];
    for (const [key, value] of map) {
      const i = index.get(key);
      if (i === undefined) continue;
      slots.push(i);
      values.push(value);
    }
    return slots.length === 0
      ? null
      : { slots: Int32Array.from(slots), values: Float32Array.from(values) };
  }

  getUniverse(universe: number): Uint8Array {
    const running = this.#running;
    if (
      !running ||
      !Number.isInteger(universe) ||
      universe < 1 ||
      universe > running.universeCount
    ) {
      return new Uint8Array(DMX_CHANNELS);
    }
    // `slice` copies out of shared memory.
    return running.host.getUniverse(universe).slice();
  }

  stats(): EngineStats {
    const running = this.#running;
    const s = running?.host.stats();
    let packetsSent = 0;
    let sendErrors = 0;
    let lastSendError: string | null = null;
    for (const { cur: o } of running?.outputs.values() ?? []) {
      if (!o) continue;
      packetsSent += o.packetsSent;
      sendErrors += o.errors;
      lastSendError = o.lastError ?? lastSendError;
    }
    return {
      engine: 'real',
      running: s?.running ?? false,
      startError: this.#startError,
      universeCount: running?.universeCount ?? 0,
      frameRateHz: s?.frameRateHz ?? this.#config?.frameRateHz ?? 0,
      frames: s?.frames ?? 0,
      lastFrameMs: s?.lastFrameMs ?? 0,
      avgFrameMs: s?.avgFrameMs ?? 0,
      p50FrameMs: s?.p50FrameMs ?? 0,
      p99FrameMs: s?.p99FrameMs ?? 0,
      maxFrameMs: s?.maxFrameMs ?? 0,
      p99JitterMs: s?.p99JitterMs ?? 0,
      maxJitterMs: s?.maxJitterMs ?? 0,
      overruns: s?.overruns ?? 0,
      restarts: s?.restarts ?? 0,
      uptimeMs: s?.uptimeMs ?? 0,
      grandMaster: this.#grandMaster,
      blackout: this.#blackout,
      channelOverrides: this.#channels.size,
      outputs: running?.outputs.size ?? 0,
      packetsSent,
      sendErrors,
      lastSendError,
      ...enttecStats(this.enttecStatus()),
      ...flattenOutputStatus(this.outputStatus()),
    };
  }

  /**
   * What each kind of configured output is doing (SPEC §8.1): Art-Net and sACN from the sinks'
   * reports (rates need the latest two), USB from the widgets' connection state. Kinds that are
   * not configured are left out.
   */
  outputStatus(): OutputStatus[] {
    const config = this.#config;
    if (!config) return [];
    const running = this.#running;
    const plan = planOutputs(config, { universeCount: this.#universeCount() });
    const context = {
      running: running?.host.stats().running ?? false,
      startError: this.#startError,
      now: Date.now(),
    };
    const readings = (protocol: 'artnet' | 'sacn'): TransportReading[] =>
      plan.transports.flatMap((transport, index) =>
        transport.protocol === protocol ? [running?.outputs.get(index) ?? {}] : [],
      );
    const count = (protocol: 'artnet' | 'sacn'): number =>
      plan.transports.filter((transport) => transport.protocol === protocol).length;
    return [
      usbStatus(this.enttecStatus(), context),
      transportStatus('artnet', count('artnet'), readings('artnet'), context),
      transportStatus('sacn', count('sacn'), readings('sacn'), context),
    ].filter((status): status is OutputStatus => status !== null);
  }

  // ---- internals ---------------------------------------------------------------------------

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task, task);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  #universeCount(): number {
    return this.#running?.universeCount ?? (this.#config ? outputUniverseCount(this.#config) : 16);
  }

  #emit(event: EngineFacadeEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty listener must not disturb the engine.
      }
    }
  }

  /** Start a host for `config`, make it current, then stop the previous one. */
  async #switchTo(config: OutputConfig): Promise<void> {
    const next = this.#createHost(config);
    try {
      await next.host.start();
    } catch (error) {
      next.detach();
      await next.host.stop().catch(() => undefined);
      throw error;
    }
    const previous = this.#running;
    this.#running = next;
    if (previous) {
      previous.detach();
      try {
        await previous.host.stop();
      } catch (error) {
        this.#emit({
          type: 'error',
          message: `previous engine did not stop cleanly: ${errorText(error)}`,
          fatal: false,
        });
      }
    }
  }

  #createHost(config: OutputConfig): Running {
    const universeCount = outputUniverseCount(config);
    const sinkConfig = {
      ...config,
      enttecInputs: this.#enttecInputs,
      artnetRoutes: this.#artnetRouter?.(config) ?? {},
    };
    const host = new EngineHost({
      ...this.#hostOptions,
      universeCount,
      frameRateHz: config.frameRateHz,
      sinkModule: this.#sinkModule,
      sinkConfig,
    });
    // Replay the mirrored control state before the worker starts.
    for (const [key, value] of this.#channels) {
      const universe = Math.floor(key / DMX_CHANNELS) + 1;
      if (universe <= universeCount) host.setChannel(universe, (key % DMX_CHANNELS) + 1, value);
    }
    if (this.#tempo.bpm !== 120) host.setTempo(this.#tempo.bpm);
    if (this.#grandMaster !== 1) host.setGrandMaster(this.#grandMaster);
    if (this.#blackout) host.setBlackout(true);
    // ... and the playback state: program, masters, programmer, parked and the cuelists that
    // were running (the new worker puts them on their active cue without fading).
    if (this.#program) {
      host.loadProgram(this.#program);
      for (const [cuelistId, level] of this.#masters) host.setCuelistMaster(cuelistId, level);
      const programmer = this.#slotValuesOf(this.#programmer);
      if (programmer) host.setProgrammer(programmer, 0);
      const parked = this.#slotValuesOf(this.#parked);
      if (parked) host.setParked(parked);
      if (this.#programmerEffects.length > 0) {
        try {
          host.setProgrammerEffects(this.#programmerEffects);
        } catch {
          // Compiled for an older slot layout: the server re-sends them after the next load.
        }
      }
      host.seedCuelistStates(this.#states);
    }

    // External input: replay the frames that are still fresh so a reconfiguration does not drop
    // a console that sends rarely.
    const now = Date.now();
    for (const mirror of this.#inputs.values()) {
      if (mirror.universe > universeCount) continue;
      if (now - mirror.at >= (mirror.opts.timeoutMs ?? DEFAULT_INPUT_TIMEOUT_MS)) continue;
      host.setInput(mirror.sourceId, mirror.universe, mirror.data, mirror.opts);
    }

    const outputs = new Map<number, TransportReading>();
    const running: Running = {
      host,
      universeCount,
      sinkConfig,
      outputs,
      enttec: new Map(),
      slotVersion: 0,
      detach() {
        for (const off of offs) off();
      },
    };
    const offs: (() => void)[] = [
      host.on('playback', ({ states, programVersion, tempo }) => {
        this.#states = states;
        this.#tempo = tempo;
        for (const listener of [...this.#playbackListeners]) {
          try {
            listener({ states, programVersion, tempo });
          } catch {
            // A faulty listener must not disturb the engine.
          }
        }
      }),
      host.on('cueEvent', (event) => {
        for (const listener of [...this.#cueListeners]) {
          try {
            listener(event);
          } catch {
            // A faulty listener must not disturb the engine.
          }
        }
      }),
      host.on('slotBuffer', ({ programVersion }) => {
        running.slotVersion = programVersion;
      }),
      host.on('error', ({ message, fatal }) => {
        this.#emit({ type: 'error', message, fatal });
      }),
      host.on('restart', ({ restarts, reason, downMs }) => {
        // A change that arrived while the worker was starting was dropped: send it again.
        this.#sendArtnetRoutes(running);
        this.#emit({ type: 'restart', restarts, reason, downMs });
      }),
      host.on('sink', ({ payload }) => {
        if (isOutputStats(payload)) {
          outputs.set(payload.index, { prev: outputs.get(payload.index)?.cur, cur: payload });
        } else if (isEnttecStatus(payload)) running.enttec.set(payload.outputId, payload);
        for (const listener of [...this.#sinkListeners]) {
          try {
            listener(payload);
          } catch {
            // A faulty listener must not disturb the engine.
          }
        }
      }),
    ];
    return running;
  }
}

/** Flat counters for `engine.stats`: the Enttec outputs configured, connected, and the last error. */
export function enttecStats(
  status: readonly EnttecOutputStatus[],
): Record<string, number | string | null> {
  return {
    enttecOutputs: status.length,
    enttecConnected: status.filter((s) => s.connected).length,
    enttecError: status.find((s) => !s.connected && s.error !== null)?.error ?? null,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
