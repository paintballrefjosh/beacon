import { Worker } from 'node:worker_threads';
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
    watchdogTimeoutMs,
    startupTimeoutMs,
    holdFrameIntervalMs,
  };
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
  private readonly intensityMasks = new Map<number, Uint8Array>();
  private grandMaster = 1;
  private blackout = false;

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

  /** Grand Master, 0..1. Scales intensity-masked channels only (see `setIntensityMask`). */
  setGrandMaster(level: number): void {
    if (!Number.isFinite(level) || level < 0 || level > 1) {
      throw new RangeError('level must be in 0..1');
    }
    this.grandMaster = level;
    this.send({ type: 'setGrandMaster', level });
  }

  /** Blackout: scales intensity-masked channels to zero. */
  setBlackout(on: boolean): void {
    this.blackout = on;
    this.send({ type: 'setBlackout', on });
  }

  /**
   * Mark which channels of a universe are intensity channels (`mask[i]` non-zero means channel
   * `i + 1`). In M1 there is no patch, so this is the only way channels become subject to the
   * Grand Master and Blackout. `mask.length` must be 512.
   */
  setIntensityMask(universe: number, mask: ArrayLike<number>): void {
    this.checkUniverse(universe);
    if (mask.length !== CHANNELS_PER_UNIVERSE) {
      throw new RangeError(`mask must have ${CHANNELS_PER_UNIVERSE} entries`);
    }
    const copy = new Uint8Array(CHANNELS_PER_UNIVERSE);
    for (let i = 0; i < CHANNELS_PER_UNIVERSE; i++) copy[i] = mask[i] ? 1 : 0;
    this.intensityMasks.set(universe, copy);
    this.send({ type: 'setIntensityMask', universe, mask: copy.slice() });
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
    const intensityMasks = [];
    for (const [universe, mask] of this.intensityMasks) {
      intensityMasks.push({ universe, mask: mask.slice() });
    }
    return { testChannels, intensityMasks, grandMaster: this.grandMaster, blackout: this.blackout };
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

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
