import type { PreMasterValues } from './playback.js';
import { Worker } from 'node:worker_threads';
import type {
  ActorSummary,
  CuelistRuntimeState,
  PlaybackProgram,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';
import { remapEffect, validateEffect } from './effects.js';
import { assertInputOptions, resolveInputConfig } from './input.js';
import type { InputOptions, ResolvedInputConfig } from './input.js';
import type {
  EngineState,
  FaultKind,
  HostToWorker,
  WorkerConfig,
  WorkerInit,
  WorkerToHost,
} from './messages.js';
import { IS_SOURCE_MODE, WORKER_ENTRY_URL } from './paths.js';
import { DEFAULT_SPIN_MS } from './scheduler.js';
import { MAX_BPM, MIN_BPM } from './tempo.js';
import {
  CHANNELS_PER_UNIVERSE,
  HEADER,
  HEADER_INTS,
  MAX_FRAME_RATE_HZ,
  MAX_UNIVERSES,
} from './shared.js';
import type { ReadonlyUint8Array } from './shared.js';
import { EMPTY_WORKER_STATS } from './stats.js';
import { assertSyntheticLoadConfig } from './synthetic-load.js';
import type { SyntheticLoadConfig } from './synthetic-load.js';
import type { WorkerStats } from './stats.js';
import { TypedEmitter } from './typed-emitter.js';
import type { EngineConfig, EngineEvents, EngineStats } from './types.js';

export interface ResolvedEngineConfig extends WorkerConfig {
  input: ResolvedInputConfig;
  watchdogTimeoutMs: number;
  startupTimeoutMs: number;
  holdFrameIntervalMs: number;
}

/** Validate an {@link EngineConfig} and fill in defaults. Throws `RangeError` / `TypeError`. */
export function resolveEngineConfig(config: EngineConfig = {}): ResolvedEngineConfig {
  const universeCount = config.universeCount ?? 16;
  if (!Number.isInteger(universeCount) || universeCount < 1 || universeCount > MAX_UNIVERSES) {
    throw new RangeError(`universeCount must be an integer in 1..${MAX_UNIVERSES}`);
  }
  const frameRateHz = config.frameRateHz ?? MAX_FRAME_RATE_HZ;
  if (!Number.isFinite(frameRateHz) || frameRateHz < 1 || frameRateHz > MAX_FRAME_RATE_HZ) {
    throw new RangeError(`frameRateHz must be in 1..${MAX_FRAME_RATE_HZ}`);
  }
  const watchdogTimeoutMs = config.watchdogTimeoutMs ?? 1000;
  if (!(watchdogTimeoutMs > 0)) throw new RangeError('watchdogTimeoutMs must be > 0');
  const startupTimeoutMs = config.startupTimeoutMs ?? 10_000;
  if (!(startupTimeoutMs > 0)) throw new RangeError('startupTimeoutMs must be > 0');
  const holdFrameIntervalMs = config.holdFrameIntervalMs ?? 1000 / frameRateHz;
  if (!(holdFrameIntervalMs > 0)) throw new RangeError('holdFrameIntervalMs must be > 0');

  let syntheticLoad: SyntheticLoadConfig | undefined;
  if (config.syntheticLoad !== undefined) {
    assertSyntheticLoadConfig(config.syntheticLoad);
    syntheticLoad = { ...config.syntheticLoad };
  }

  let sinkModule: string | null = null;
  if (config.sinkModule !== undefined) {
    sinkModule = config.sinkModule instanceof URL ? config.sinkModule.href : config.sinkModule;
    if (sinkModule === '') throw new TypeError('sinkModule must not be empty');
  }

  return {
    universeCount,
    frameRateHz,
    sinkModule,
    sinkConfig: config.sinkConfig,
    heartbeatEveryFrames: Math.max(1, Math.round(frameRateHz / 4)),
    spinMs: DEFAULT_SPIN_MS,
    syntheticLoad: syntheticLoad ?? null,
    input: resolveInputConfig(config.input),
    watchdogTimeoutMs,
    startupTimeoutMs,
    holdFrameIntervalMs,
  };
}

/** Host-side copy of one external input source (the visualization / restart mirror). */
interface HostInput {
  /** Exactly 512 bytes: posted to the worker as is (its backing buffer is the clone). */
  data: Uint8Array;
  length: number;
  opts: InputOptions;
  /** `performance.now()` of the last update. */
  at: number;
}

type HostState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped';

const STOP_TIMEOUT_MS = 5000;
const MAX_RESTART_BACKOFF_MS = 5000;

/**
 * Main-thread handle to the engine worker. See README for the full architecture.
 *
 * The host owns the `SharedArrayBuffer` that holds every universe's output, so the buffers
 * (and the last frame) survive worker crashes. It mirrors all control state (test channels,
 * intensity masks, Grand Master, Blackout) so a replacement worker resumes seamlessly.
 */
export class EngineHost extends TypedEmitter<EngineEvents> {
  readonly config: Readonly<ResolvedEngineConfig>;

  private readonly onHoldFrame: EngineConfig['onHoldFrame'];
  private readonly universeBuffer: SharedArrayBuffer;
  private readonly headerBuffer: SharedArrayBuffer;
  private readonly header: Int32Array;
  private readonly views: Uint8Array[] = [];

  // Mirrored control state (re-sent to every new worker).
  private readonly testChannels = new Map<number, number>();
  private grandMaster = 1;
  private blackout = false;
  private program: PlaybackProgram | null = null;
  /** Last cuelist states the worker reported (used to resume after a restart). */
  private cuelistStates: CuelistRuntimeState[] = [];
  private readonly masters = new Map<string, number>();
  /** Programmer values by slot index of `program`. */
  private programmer = new Map<number, number>();
  /** Parked values by slot index of `program`. */
  private parked = new Map<number, number>();
  private slotView: Float32Array | null = null;
  /** `readPreMasterValues` calls waiting for the worker, by request id. */
  private readonly preMasterWaiting = new Map<number, (reply: PreMasterValues | null) => void>();
  private nextRequestId = 0;
  /** Programmer effects, compiled against `program`. */
  private programmerEffects: ProgramEffect[] = [];
  /** Global tempo: `bpm` as set/reported, `beatPhase` as of the last worker report. */
  private tempoState = { bpm: 120, beatPhase: 0 };
  /** External input mirror: source id -> universe -> latest data. */
  private readonly inputs = new Map<string, Map<number, HostInput>>();

  private hostState: HostState = 'idle';
  private worker: Worker | null = null;
  private workerReady = false;
  private generation = 0;
  private startDeferred: { resolve(): void; reject(error: Error): void } | null = null;
  private stopPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;

  private startupTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private holdTimer: NodeJS.Timeout | null = null;
  private respawnTimer: NodeJS.Timeout | null = null;

  private lastCounter = 0;
  private lastProgressAt = 0;
  private restartCount = 0;
  private failureStreak = 0;
  private overrunsCarried = 0;
  private workerStats: WorkerStats = EMPTY_WORKER_STATS;
  private startedAt = 0;
  private downSince: number | null = null;
  private lastFailure = '';

  constructor(config: EngineConfig = {}) {
    super();
    this.config = resolveEngineConfig(config);
    this.onHoldFrame = config.onHoldFrame;
    const { universeCount } = this.config;
    this.universeBuffer = new SharedArrayBuffer(universeCount * CHANNELS_PER_UNIVERSE);
    this.headerBuffer = new SharedArrayBuffer(HEADER_INTS * Int32Array.BYTES_PER_ELEMENT);
    this.header = new Int32Array(this.headerBuffer);
    for (let u = 0; u < universeCount; u++) {
      this.views.push(
        new Uint8Array(this.universeBuffer, u * CHANNELS_PER_UNIVERSE, CHANNELS_PER_UNIVERSE),
      );
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /** Spawn the worker and resolve once its sinks are open and the frame loop is running. */
  start(): Promise<void> {
    if (this.hostState === 'starting' || this.hostState === 'running') {
      return this.startPromise ?? Promise.resolve();
    }
    if (this.hostState === 'stopping') {
      return Promise.reject(new Error('engine is stopping'));
    }
    this.hostState = 'starting';
    this.downSince = null;
    this.failureStreak = 0;
    this.restartCount = 0;
    this.overrunsCarried = 0;
    this.workerStats = EMPTY_WORKER_STATS;
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.startDeferred = { resolve, reject };
    });
    this.watchdogTimer = setInterval(
      () => {
        this.checkWatchdog();
      },
      Math.max(5, Math.min(this.config.watchdogTimeoutMs / 4, 250)),
    );
    this.spawn();
    return this.startPromise;
  }

  /**
   * Graceful stop: the worker stops its loop, awaits every sink's `close()` (so transports can
   * send termination packets) and exits. Falls back to `terminate()` after 5 s.
   */
  stop(): Promise<void> {
    if (this.hostState === 'idle' || this.hostState === 'stopped') return Promise.resolve();
    this.stopPromise ??= this.doStop();
    return this.stopPromise;
  }

  private async doStop(): Promise<void> {
    this.hostState = 'stopping';
    this.clearTimers();
    this.startDeferred?.reject(new Error('engine stopped before it finished starting'));
    this.startDeferred = null;

    const worker = this.worker;
    this.worker = null;
    this.dropPreMasterRequests();
    if (worker) {
      const exited = new Promise<void>((resolve) => {
        worker.once('exit', () => {
          resolve();
        });
      });
      if (this.workerReady) {
        worker.postMessage({ type: 'stop' } satisfies HostToWorker);
        const timeout = new Promise<'timeout'>((resolve) => {
          const t = setTimeout(() => {
            resolve('timeout');
          }, STOP_TIMEOUT_MS);
          void exited.then(() => {
            clearTimeout(t);
          });
        });
        if ((await Promise.race([exited, timeout])) === 'timeout') await worker.terminate();
      } else {
        await worker.terminate();
      }
      await exited;
    }
    this.workerReady = false;
    this.generation++;
    this.hostState = 'stopped';
    this.startPromise = null;
    this.stopPromise = null;
  }

  // ---------------------------------------------------------------- control API

  /**
   * Force a raw channel (backs `output.setChannelTest`). `universe` is 1-based, `channel`
   * 1..512, `value` 0..255 or `null` to release the channel.
   */
  setChannel(universe: number, channel: number, value: number | null): void {
    this.checkUniverse(universe);
    if (!Number.isInteger(channel) || channel < 1 || channel > CHANNELS_PER_UNIVERSE) {
      throw new RangeError(`channel must be an integer in 1..${CHANNELS_PER_UNIVERSE}`);
    }
    if (value !== null && (!Number.isInteger(value) || value < 0 || value > 255)) {
      throw new RangeError('value must be an integer in 0..255 or null');
    }
    const key = (universe - 1) * CHANNELS_PER_UNIVERSE + (channel - 1);
    if (value === null) this.testChannels.delete(key);
    else this.testChannels.set(key, value);
    this.send({ type: 'setChannel', universe, channel, value });
  }

  /** Grand Master, 0..1. Scales every intensity slot of the loaded program (incl. virtual). */
  setGrandMaster(level: number): void {
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      throw new RangeError('level must be in 0..1');
    }
    this.grandMaster = level;
    this.send({ type: 'setGrandMaster', level });
  }

  /** Blackout: scales every intensity slot to zero. Raw test channels are not affected. */
  setBlackout(on: boolean): void {
    this.blackout = on;
    this.send({ type: 'setBlackout', on });
  }

  // ---------------------------------------------------------------- external input API

  /**
   * Feed external DMX (sACN, Art-Net, a USB widget, SPEC 8.2) into the engine as a merge source.
   * Call it for every received frame; `data` (1..512 slots, slot 1 first) is copied, so the caller
   * may reuse the array. The source is identified by `(sourceId, universe)`; `opts.mode` picks
   * `htp` / `ltp` / `priority` merging with Beacon's output (see `InputLayer` for the exact rules
   * and where in the pipeline it applies). A source that stops calling this is released after
   * `timeoutMs` (default `EngineConfig.input.timeoutMs`), snapping or fading per `release`; the
   * `'input'` event reports `lost`. Per call this allocates only the message clone.
   */
  setInput(sourceId: string, universe: number, data: Uint8Array, opts: InputOptions): void {
    this.checkUniverse(universe);
    if (typeof sourceId !== 'string' || sourceId === '') {
      throw new TypeError('sourceId must be a non-empty string');
    }
    if (!(data instanceof Uint8Array) || data.length < 1 || data.length > CHANNELS_PER_UNIVERSE) {
      throw new RangeError(`data must be a Uint8Array of 1..${CHANNELS_PER_UNIVERSE} slots`);
    }
    assertInputOptions(opts);
    let byUniverse = this.inputs.get(sourceId);
    if (!byUniverse) {
      byUniverse = new Map();
      this.inputs.set(sourceId, byUniverse);
    }
    let entry = byUniverse.get(universe);
    if (!entry) {
      entry = { data: new Uint8Array(CHANNELS_PER_UNIVERSE), length: 0, opts, at: 0 };
      byUniverse.set(universe, entry);
    }
    entry.data.fill(0, data.length);
    entry.data.set(data);
    entry.length = data.length;
    entry.opts = opts;
    entry.at = performance.now();
    this.send({
      type: 'setInput',
      sourceId,
      universe,
      data: entry.data,
      length: data.length,
      opts,
    });
  }

  /** Remove a source now (all its universes, or just `universe`). Idempotent. */
  clearInput(sourceId: string, universe?: number): void {
    const byUniverse = this.inputs.get(sourceId);
    if (byUniverse) {
      if (universe === undefined) byUniverse.clear();
      else byUniverse.delete(universe);
      if (byUniverse.size === 0) this.inputs.delete(sourceId);
    }
    this.send(
      universe === undefined
        ? { type: 'clearInput', sourceId }
        : { type: 'clearInput', sourceId, universe },
    );
  }

  /**
   * The latest data a source delivered for a universe (a 512-slot read-only live view; slots past
   * the source's frame length are zero), or `null` when the source is unknown, cleared or timed
   * out. For visualizing external sources and for threshold triggers; it is the host's copy, so
   * it works without the worker.
   */
  getInputUniverse(sourceId: string, universe: number): ReadonlyUint8Array | null {
    const entry = this.inputs.get(sourceId)?.get(universe);
    if (!entry || this.inputExpired(entry)) return null;
    return entry.data;
  }

  /** Live external sources (for an input monitor): id, universe, mode, priority, slots and age. */
  listInputs(): {
    sourceId: string;
    universe: number;
    mode: InputOptions['mode'];
    priority: number;
    length: number;
    ageMs: number;
  }[] {
    const now = performance.now();
    const out = [];
    for (const [sourceId, byUniverse] of this.inputs) {
      for (const [universe, e] of byUniverse) {
        if (this.inputExpired(e, now)) continue;
        out.push({
          sourceId,
          universe,
          mode: e.opts.mode,
          priority: e.opts.priority ?? 100,
          length: e.length,
          ageMs: now - e.at,
        });
      }
    }
    return out;
  }

  private inputExpired(entry: HostInput, now = performance.now()): boolean {
    return now - entry.at >= (entry.opts.timeoutMs ?? this.config.input.timeoutMs);
  }

  /**
   * Send an opaque command to the output sinks (`OutputSink.onCommand`); answers come back as
   * `'sink'` events. Used for sink-owned hardware such as RDM through a USB widget. Dropped while
   * the worker is down.
   */
  sendSinkCommand(payload: unknown): void {
    this.send({ type: 'sinkCommand', payload });
  }

  // ---------------------------------------------------------------- playback API

  /**
   * Load a compiled program (SPEC §5.5). Safe while running: active cuelists stay on the same
   * cue id, the programmer and parked values already held are remapped by slot key, masters
   * are kept. After this call (and the resulting `slotBuffer` event) `getSlotValues()` returns
   * a new array.
   *
   * Ordering: messages are applied in order. `setProgrammer`/`setParked` called after this
   * refer to the new program's slot indexes; the host's own mirror (used to resume after a
   * worker restart) is remapped by key here, so callers do not have to resend, but resending
   * after a load is harmless.
   */
  loadProgram(program: PlaybackProgram): void {
    if (this.program) this.remapMirror(this.program, program);
    this.program = program;
    this.send({ type: 'loadProgram', program });
  }

  /**
   * Seed the cuelist states a (re)started worker resumes from (see `EngineState.cuelists`):
   * lists that are active in `states` are put on their active cue without fading when the
   * worker starts. Call it before `start()` with the last `playback` states of a previous host
   * to hand playback over to a new one (output reconfiguration).
   */
  seedCuelistStates(states: readonly CuelistRuntimeState[]): void {
    this.cuelistStates = [...states];
  }

  /**
   * Fire the next cue (the first when the list is idle or released). `by`, here and below, is who
   * asked: it comes back in the cue events this causes.
   */
  go(cuelistId: string, by?: ActorSummary): void {
    this.send({ type: 'go', cuelistId, by });
  }

  /** Go to the previous cue (its own timing, or `settings.backTimeSec`). */
  back(cuelistId: string, by?: ActorSummary): void {
    this.send({ type: 'back', cuelistId, by });
  }

  /** Pause, resume (`false`) or toggle (omitted) the transition of a cuelist. */
  pause(cuelistId: string, paused?: boolean): void {
    this.send(
      paused === undefined ? { type: 'pause', cuelistId } : { type: 'pause', cuelistId, paused },
    );
  }

  /**
   * Go directly to cue `cueIndex` (0-based index into the cuelist's cues). `direct: false` when it
   * is normal playback all the same (timecode reaching a cue).
   */
  jump(cuelistId: string, cueIndex: number, by?: ActorSummary, direct?: boolean): void {
    if (!Number.isInteger(cueIndex) || cueIndex < 0) {
      throw new RangeError('cueIndex must be a non-negative integer');
    }
    this.send({ type: 'jump', cuelistId, cueIndex, by, direct });
  }

  /** Put a cuelist on a cue at once, without its fade (picking up after a server restart). */
  restoreCuelist(cuelistId: string, cueId: string, cueIndex: number): void {
    this.send({ type: 'restoreCuelist', cuelistId, cueId, cueIndex });
  }

  /** Fade the cuelist out over `timeSec` (default: its `releaseTimeSec`) and deactivate it. */
  release(cuelistId: string, timeSec?: number, by?: ActorSummary): void {
    if (timeSec === undefined) {
      this.send({ type: 'release', cuelistId, by });
      return;
    }
    assertSeconds(timeSec, 'timeSec');
    this.send({ type: 'release', cuelistId, timeSec, by });
  }

  /** Release every cuelist. */
  releaseAll(timeSec?: number, by?: ActorSummary): void {
    if (timeSec === undefined) {
      this.send({ type: 'releaseAll', by });
      return;
    }
    assertSeconds(timeSec, 'timeSec');
    this.send({ type: 'releaseAll', timeSec, by });
  }

  /** Cuelist master, 0..1: scales that cuelist's intensity contribution before merging. */
  setCuelistMaster(cuelistId: string, level: number): void {
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      throw new RangeError('level must be in 0..1');
    }
    this.masters.set(cuelistId, level);
    this.send({ type: 'setCuelistMaster', cuelistId, level });
  }

  /** Set programmer values (sparse); they fade in over `fadeSec` and override cuelists. */
  setProgrammer(values: SlotValues, fadeSec = 0): void {
    assertSlotValues(values);
    assertSeconds(fadeSec, 'fadeSec');
    for (let k = 0; k < values.slots.length; k++) {
      this.programmer.set(values.slots[k] as number, values.values[k] as number);
    }
    this.send({ type: 'setProgrammer', values: cloneSlotValues(values), fadeSec });
  }

  /** Fade the whole programmer out over `fadeSec`. */
  clearProgrammer(fadeSec = 0): void {
    assertSeconds(fadeSec, 'fadeSec');
    this.programmer.clear();
    this.send({ type: 'clearProgrammer', fadeSec });
  }

  /** Replace the parked set: absolute overrides above the programmer (empty = unpark all). */
  setParked(values: SlotValues): void {
    assertSlotValues(values);
    this.parked = new Map();
    for (let k = 0; k < values.slots.length; k++) {
      this.parked.set(values.slots[k] as number, values.values[k] as number);
    }
    this.send({ type: 'setParked', values: cloneSlotValues(values) });
  }

  /**
   * Replace the programmer's effects (SPEC §6), compiled against the loaded program: they run in
   * the programmer layer after programmer values. An effect id that keeps running continues
   * without a phase reset; new ones fade in by their `fadeInSec`, removed ones fade out by their
   * `fadeOutSec`. `[]` removes them all. They survive a worker restart and (remapped by slot
   * key) a program load.
   */
  setProgrammerEffects(effects: readonly ProgramEffect[]): void {
    const slotCount = this.program?.slots.length ?? 0;
    for (const effect of effects) validateEffect(effect, slotCount, 'setProgrammerEffects');
    this.programmerEffects = [...effects];
    this.send({ type: 'setProgrammerEffects', effects: [...effects] });
  }

  /** Global tempo in BPM (1..999). Tempo-mode effects follow it without a phase jump. */
  setTempo(bpm: number): void {
    if (!Number.isFinite(bpm) || bpm < MIN_BPM || bpm > MAX_BPM) {
      throw new RangeError(`bpm must be in ${MIN_BPM}..${MAX_BPM}`);
    }
    this.tempoState = { ...this.tempoState, bpm };
    this.send({ type: 'setTempo', bpm });
  }

  /**
   * Tap tempo: `at` is the wall-clock epoch ms of the tap (default now). The engine averages the
   * last 8 taps (a gap over 3 s starts a new sequence) and re-anchors the beat so the tap is a
   * downbeat; see `TempoClock`.
   */
  tap(at: number = Date.now()): void {
    if (!Number.isFinite(at)) throw new RangeError('at must be a finite epoch time in ms');
    this.send({ type: 'tapBeat', at });
  }

  /** The tempo as last reported by the worker (or set through `setTempo`). */
  getTempo(): { bpm: number; beatPhase: number } {
    return { ...this.tempoState };
  }

  /**
   * Live merged per-slot values (normalized 0..1, after cuelists, programmer, parked and
   * masters; before the virtual dimmer, curves and encoding), indexed like
   * `PlaybackProgram.slots`. Backed by a `SharedArrayBuffer` the worker updates on every frame
   * that computes (it stops updating while nothing moves). `null` until the first program is
   * loaded and acknowledged by the worker. **A new array is created for every loaded program**
   * (and by a worker restart): re-read this after the `slotBuffer` event. While the worker is
   * down the last values stay readable.
   */
  getSlotValues(): Float32Array | null {
    return this.slotView;
  }

  /**
   * The merged per-slot values **before the masters** (see
   * `PlaybackEngine.requestPreMaster`): cuelists with their masters at full, programmer and
   * parked values, no Grand Master or Blackout, indexed like the slots of `programVersion`. A
   * copy, computed by the worker on its next frame after the commands sent before this call.
   * Resolves `null` when the worker is not running, dies, or does not answer within
   * `timeoutMs`.
   */
  readPreMasterValues(timeoutMs = 1000): Promise<PreMasterValues | null> {
    if (!this.isRunning) return Promise.resolve(null);
    const requestId = ++this.nextRequestId;
    return new Promise((resolve) => {
      const done = (reply: PreMasterValues | null): void => {
        clearTimeout(timer);
        this.preMasterWaiting.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => {
        done(null);
      }, timeoutMs);
      this.preMasterWaiting.set(requestId, done);
      this.send({ type: 'readPreMaster', requestId });
    });
  }

  /** The worker is gone: nobody will answer. */
  private dropPreMasterRequests(): void {
    for (const done of [...this.preMasterWaiting.values()]) done(null);
  }

  /** Re-index the programmer/parked mirrors from one program's slots to another's, by key. */
  private remapMirror(from: PlaybackProgram, to: PlaybackProgram): void {
    const indexByKey = new Map<string, number>();
    to.slots.forEach((slot, index) => indexByKey.set(slot.key, index));
    const remap = (map: Map<number, number>): Map<number, number> => {
      const out = new Map<number, number>();
      for (const [slot, value] of map) {
        const key = from.slots[slot]?.key;
        const next = key === undefined ? undefined : indexByKey.get(key);
        if (next !== undefined) out.set(next, value);
      }
      return out;
    };
    this.programmer = remap(this.programmer);
    this.parked = remap(this.parked);
    this.programmerEffects = this.programmerEffects.map((effect) =>
      remapEffect(effect, (slot) => {
        const key = from.slots[slot]?.key;
        return key === undefined ? -1 : (indexByKey.get(key) ?? -1);
      }),
    );
  }

  /**
   * Read-only live view of the last frame of a universe (1-based). It is shared memory: it
   * keeps changing as frames are produced and keeps the last frame while the worker is down.
   */
  getUniverse(universe: number): ReadonlyUint8Array {
    this.checkUniverse(universe);
    return this.views[universe - 1] as Uint8Array;
  }

  /** Total frames produced (monotonic across restarts). */
  get frameCount(): number {
    return Atomics.load(this.header, HEADER.FRAME_COUNTER);
  }

  /** Universes that changed in the most recent frame (cheap; reads the shared header). */
  get lastDirtyCount(): number {
    return Atomics.load(this.header, HEADER.LAST_DIRTY_COUNT);
  }

  get isRunning(): boolean {
    return this.hostState === 'running' && this.workerReady;
  }

  get restarts(): number {
    return this.restartCount;
  }

  /** Resolve once `count` more frames were produced. Rejects after `timeoutMs`. */
  waitForFrames(count = 1, timeoutMs = 5000): Promise<number> {
    const target = this.frameCount + count;
    const deadline = performance.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const poll = (): void => {
        const frames = this.frameCount;
        if (frames >= target) resolve(frames);
        else if (performance.now() > deadline) {
          reject(new Error(`timed out waiting for ${count} frame(s)`));
        } else setTimeout(poll, 2);
      };
      poll();
    });
  }

  stats(): EngineStats {
    const w = this.workerStats;
    return {
      running: this.isRunning,
      frames: this.frameCount,
      frameRateHz: this.config.frameRateHz,
      lastFrameMs: w.lastFrameMs,
      avgFrameMs: w.avgFrameMs,
      p50FrameMs: w.p50FrameMs,
      p99FrameMs: w.p99FrameMs,
      maxFrameMs: w.maxFrameMs,
      p99JitterMs: w.p99JitterMs,
      maxJitterMs: w.maxJitterMs,
      overruns: this.overrunsCarried + w.overruns,
      restarts: this.restartCount,
      uptimeMs: this.startedAt === 0 ? 0 : performance.now() - this.startedAt,
    };
  }

  /**
   * Test hook for the watchdog: make the worker throw, `process.exit`, or hang forever.
   * Not part of the stable API.
   */
  injectFault(kind: FaultKind): void {
    this.send({ type: 'fault', kind });
  }

  // ---------------------------------------------------------------- worker management

  private checkUniverse(universe: number): void {
    if (!Number.isInteger(universe) || universe < 1 || universe > this.config.universeCount) {
      throw new RangeError(`universe must be an integer in 1..${this.config.universeCount}`);
    }
  }

  private send(message: HostToWorker): void {
    if (this.worker) this.worker.postMessage(message);
  }

  private snapshotState(): EngineState {
    const testChannels = [];
    for (const [key, value] of this.testChannels) {
      testChannels.push({
        universe: Math.floor(key / CHANNELS_PER_UNIVERSE) + 1,
        channel: (key % CHANNELS_PER_UNIVERSE) + 1,
        value,
      });
    }
    const masters = [];
    for (const [cuelistId, level] of this.masters) masters.push({ cuelistId, level });
    return {
      testChannels,
      grandMaster: this.grandMaster,
      blackout: this.blackout,
      program: this.program,
      cuelists: this.cuelistStates,
      masters,
      programmer: toSlotValues(this.programmer),
      parked: toSlotValues(this.parked),
      programmerEffects: this.programmerEffects,
      tempo: this.tempoState,
      inputs: this.snapshotInputs(),
    };
  }

  /** Live input sources, for re-applying them to a restarted worker. */
  private snapshotInputs(): NonNullable<EngineState['inputs']> {
    const out: NonNullable<EngineState['inputs']> = [];
    const now = performance.now();
    for (const [sourceId, byUniverse] of this.inputs) {
      for (const [universe, e] of byUniverse) {
        if (this.inputExpired(e, now)) continue;
        out.push({
          sourceId,
          universe,
          data: Uint8Array.from(e.data),
          length: e.length,
          opts: e.opts,
        });
      }
    }
    return out;
  }

  private spawn(): void {
    const generation = ++this.generation;
    const { startupTimeoutMs } = this.config;
    const workerConfig: WorkerConfig = {
      universeCount: this.config.universeCount,
      frameRateHz: this.config.frameRateHz,
      sinkModule: this.config.sinkModule,
      sinkConfig: this.config.sinkConfig,
      heartbeatEveryFrames: this.config.heartbeatEveryFrames,
      spinMs: this.config.spinMs,
      syntheticLoad: this.config.syntheticLoad ?? null,
      input: this.config.input,
    };
    const init: WorkerInit = {
      config: workerConfig,
      universes: this.universeBuffer,
      header: this.headerBuffer,
      state: this.snapshotState(),
    };
    let worker: Worker;
    try {
      worker = new Worker(WORKER_ENTRY_URL, {
        workerData: init,
        name: 'beacon-engine',
        // Source mode: resolve `@beacon/*` workspace imports to TS sources and hide Node's
        // type-stripping warning. Built mode inherits the parent's flags unchanged.
        execArgv: IS_SOURCE_MODE
          ? [
              ...process.execArgv,
              '--conditions=@beacon/source',
              '--disable-warning=ExperimentalWarning',
            ]
          : undefined,
      });
    } catch (error) {
      this.failWorker(generation, `could not spawn worker: ${describe(error)}`);
      return;
    }
    this.worker = worker;
    this.workerReady = false;
    worker.on('message', (message: WorkerToHost) => {
      this.onMessage(generation, message);
    });
    worker.on('error', (error: Error) => {
      this.failWorker(generation, `worker error: ${describe(error)}`);
    });
    worker.on('exit', (code) => {
      this.failWorker(generation, `worker exited with code ${code}`);
    });
    this.startupTimer = setTimeout(() => {
      this.failWorker(generation, `worker did not start within ${startupTimeoutMs} ms`);
    }, startupTimeoutMs);
  }

  private onMessage(generation: number, message: WorkerToHost): void {
    if (generation !== this.generation) return;
    switch (message.type) {
      case 'ready':
        this.onReady();
        break;
      case 'heartbeat':
        this.emit('frame', { frame: this.frameCount });
        break;
      case 'stats':
        this.workerStats = message.stats;
        this.emit('stats', this.stats());
        break;
      case 'sink':
        this.emit('sink', { payload: message.payload });
        break;
      case 'input':
        this.emit('input', {
          kind: message.kind,
          sourceId: message.sourceId,
          universe: message.universe,
        });
        break;
      case 'playback':
        this.cuelistStates = message.states;
        this.tempoState = message.tempo;
        this.emit('playback', {
          states: message.states,
          programVersion: message.programVersion,
          tempo: message.tempo,
        });
        break;
      case 'cueEvent':
        this.emit('cueEvent', {
          kind: message.kind,
          cuelistId: message.cuelistId,
          cueId: message.cueId,
          at: message.at,
          by: message.by,
          direct: message.direct,
        });
        break;
      case 'slotBuffer':
        this.slotView = new Float32Array(message.buffer, 0, message.slotCount);
        this.emit('slotBuffer', {
          slotCount: message.slotCount,
          programVersion: message.programVersion,
        });
        break;
      case 'preMaster':
        this.preMasterWaiting.get(message.requestId)?.({
          values: message.values,
          programVersion: message.programVersion,
        });
        break;
      case 'error':
        this.emit('error', { message: message.message, fatal: message.fatal });
        break;
      case 'stopped':
        break;
    }
  }

  private onReady(): void {
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    this.workerReady = true;
    this.lastCounter = this.frameCount;
    this.lastProgressAt = performance.now();
    this.failureStreak = 0;
    if (this.hostState === 'starting') {
      this.hostState = 'running';
      this.startedAt = performance.now();
      this.startDeferred?.resolve();
      this.startDeferred = null;
    } else if (this.downSince !== null) {
      const downMs = performance.now() - this.downSince;
      this.downSince = null;
      this.stopHold();
      this.emit('restart', { restarts: this.restartCount, reason: this.lastFailure, downMs });
    }
  }

  private checkWatchdog(): void {
    if (!this.workerReady || this.hostState !== 'running') return;
    const counter = this.frameCount;
    const now = performance.now();
    if (counter !== this.lastCounter) {
      this.lastCounter = counter;
      this.lastProgressAt = now;
    } else if (now - this.lastProgressAt > this.config.watchdogTimeoutMs) {
      this.failWorker(
        this.generation,
        `frame counter stalled for more than ${this.config.watchdogTimeoutMs} ms`,
      );
    }
  }

  /** Tear down the current worker and (unless the first start failed) schedule a restart. */
  private failWorker(generation: number, reason: string): void {
    if (generation !== this.generation) return;
    if (this.hostState !== 'starting' && this.hostState !== 'running') return;
    this.generation++; // ignore anything else the dying worker says
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    const worker = this.worker;
    this.worker = null;
    this.workerReady = false;
    this.dropPreMasterRequests();
    worker?.terminate().catch(() => undefined);

    if (this.hostState === 'starting') {
      // Initial start failed: report it to the caller instead of retrying forever.
      this.clearTimers();
      this.hostState = 'stopped';
      this.startPromise = null;
      this.startDeferred?.reject(new Error(`engine failed to start: ${reason}`));
      this.startDeferred = null;
      return;
    }

    this.restartCount++;
    this.overrunsCarried += this.workerStats.overruns;
    this.workerStats = { ...this.workerStats, overruns: 0 };
    this.lastFailure = reason;
    this.downSince ??= performance.now();
    this.emit('error', { message: reason, fatal: true });
    this.startHold();

    const delay =
      this.failureStreak === 0
        ? 0
        : Math.min(100 * 2 ** (this.failureStreak - 1), MAX_RESTART_BACKOFF_MS);
    this.failureStreak++;
    this.respawnTimer = setTimeout(() => {
      this.respawnTimer = null;
      if (this.hostState === 'running') this.spawn();
    }, delay);
  }

  // ---------------------------------------------------------------- hold frames

  private startHold(): void {
    if (!this.onHoldFrame || this.holdTimer) return;
    this.holdTick();
    this.holdTimer = setInterval(() => {
      this.holdTick();
    }, this.config.holdFrameIntervalMs);
  }

  private stopHold(): void {
    if (this.holdTimer) clearInterval(this.holdTimer);
    this.holdTimer = null;
  }

  private holdTick(): void {
    try {
      this.onHoldFrame?.(this.views);
    } catch (error) {
      this.emit('error', { message: `onHoldFrame threw: ${describe(error)}`, fatal: false });
    }
  }

  private clearTimers(): void {
    for (const t of [this.startupTimer, this.respawnTimer]) if (t) clearTimeout(t);
    for (const t of [this.watchdogTimer, this.holdTimer]) if (t) clearInterval(t);
    this.startupTimer = this.respawnTimer = this.watchdogTimer = this.holdTimer = null;
  }
}

function assertSeconds(value: number, name: string): void {
  if (!Number.isFinite(value) || value < 0) throw new RangeError(`${name} must be >= 0`);
}

function assertSlotValues(values: SlotValues): void {
  if (values.slots.length !== values.values.length) {
    throw new RangeError('SlotValues.slots and SlotValues.values must have the same length');
  }
}

function cloneSlotValues(values: SlotValues): SlotValues {
  return { slots: values.slots.slice(), values: values.values.slice() };
}

function toSlotValues(map: ReadonlyMap<number, number>): SlotValues | null {
  if (map.size === 0) return null;
  const slots = new Int32Array(map.size);
  const values = new Float32Array(map.size);
  let i = 0;
  for (const [slot, value] of map) {
    slots[i] = slot;
    values[i++] = value;
  }
  return { slots, values };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
