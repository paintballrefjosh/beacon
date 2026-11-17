import type { HostToWorker, WorkerConfig, EngineState, WorkerToHost } from './messages.js';
import { Pipeline } from './pipeline.js';
import { FrameScheduler, systemClock } from './scheduler.js';
import type { SchedulerClock } from './scheduler.js';
import { CHANNELS_PER_UNIVERSE, ENGINE_STATE, HEADER } from './shared.js';
import type { FrameInfo, OutputSink } from './sink.js';
import { FrameStats } from './stats.js';
import { SyntheticLoadStage } from './synthetic-load.js';

export interface EngineRuntimeOptions {
  config: Pick<
    WorkerConfig,
    'universeCount' | 'frameRateHz' | 'heartbeatEveryFrames' | 'spinMs' | 'syntheticLoad'
  >;
  /** Shared universe buffer, `universeCount * 512` bytes. */
  universes: SharedArrayBuffer;
  /** Shared Int32 header (see `HEADER`). */
  header: SharedArrayBuffer;
  sinks: OutputSink[];
  post: (message: WorkerToHost) => void;
  /** Publish a stats snapshot every N frames (default: about once per second). */
  statsEveryFrames?: number;
  clock?: SchedulerClock;
}

/**
 * The engine proper: pipeline + sinks + scheduler + stats. It has no dependency on
 * `worker_threads`, so it is unit-testable in-process; `worker.ts` is a thin shell around it.
 *
 * Hot path (`runFrame`): no object allocation. Universe views, the `FrameInfo` object, stats
 * ring buffers and all pipeline arrays are created once in the constructor.
 */
export class EngineRuntime {
  readonly pipeline: Pipeline;
  readonly stats = new FrameStats();
  readonly periodMs: number;

  private readonly sinks: OutputSink[];
  private readonly views: Uint8Array[];
  private readonly header: Int32Array;
  private readonly post: (message: WorkerToHost) => void;
  private readonly clock: SchedulerClock;
  private readonly scheduler: FrameScheduler;
  private readonly heartbeatEvery: number;
  private readonly statsEvery: number;
  private readonly info: FrameInfo;
  private frame = 0;
  private sinkErrors = 0;
  private reportedSinkErrors = 0;
  private lastSinkError = '';
  private opened = false;

  constructor(options: EngineRuntimeOptions) {
    const { universeCount, frameRateHz } = options.config;
    this.clock = options.clock ?? systemClock;
    this.post = options.post;
    this.sinks = options.sinks;
    this.periodMs = 1000 / frameRateHz;
    this.heartbeatEvery = Math.max(1, options.config.heartbeatEveryFrames);
    this.statsEvery = Math.max(1, options.statsEveryFrames ?? Math.round(frameRateHz));
    this.header = new Int32Array(options.header);

    const all = new Uint8Array(options.universes);
    this.pipeline = new Pipeline(universeCount, all);
    if (options.config.syntheticLoad) {
      this.pipeline.append(
        new SyntheticLoadStage(universeCount, frameRateHz, options.config.syntheticLoad),
      );
    }
    this.views = [];
    for (let u = 0; u < universeCount; u++) {
      this.views.push(all.subarray(u * CHANNELS_PER_UNIVERSE, (u + 1) * CHANNELS_PER_UNIVERSE));
    }
    this.info = { frame: 0, dirty: this.pipeline.state.dirty, dirtyCount: 0 };

    this.scheduler = new FrameScheduler({
      periodMs: this.periodMs,
      spinMs: options.config.spinMs,
      clock: this.clock,
      onTick: (_index, scheduled, actual) => {
        this.runFrame(scheduled, actual);
      },
    });
  }

  /** Restore mirrored state (used at start and after a watchdog restart). */
  applyState(state: EngineState): void {
    const s = this.pipeline.state;
    for (const t of state.testChannels) s.setTestChannel(t.universe, t.channel, t.value);
    for (const m of state.intensityMasks) s.setIntensityMask(m.universe, m.mask);
    s.grandMaster = state.grandMaster;
    s.blackout = state.blackout;
  }

  handle(message: HostToWorker): void {
    const s = this.pipeline.state;
    switch (message.type) {
      case 'setChannel':
        s.setTestChannel(message.universe, message.channel, message.value);
        break;
      case 'setGrandMaster':
        s.grandMaster = message.level;
        break;
      case 'setBlackout':
        s.blackout = message.on;
        break;
      case 'setIntensityMask':
        s.setIntensityMask(message.universe, message.mask);
        break;
      case 'fault':
      case 'stop':
        // Handled by the worker shell.
        break;
    }
  }

  /** Open all sinks. Rejects (after closing what opened) if any sink fails to open. */
  async open(): Promise<void> {
    const opened: OutputSink[] = [];
    try {
      for (const sink of this.sinks) {
        await sink.open();
        opened.push(sink);
      }
    } catch (error) {
      await Promise.allSettled(opened.map((s) => s.close()));
      throw error;
    }
    this.opened = true;
  }

  /** Start the frame loop. Call after `open()`. */
  start(): void {
    Atomics.store(this.header, HEADER.STATE, ENGINE_STATE.RUNNING);
    this.scheduler.start();
  }

  /** Stop the loop and close the sinks (they may send termination packets). */
  async stop(): Promise<void> {
    this.scheduler.stop();
    Atomics.store(this.header, HEADER.STATE, ENGINE_STATE.STOPPING);
    if (this.opened) {
      this.opened = false;
      const results = await Promise.allSettled(this.sinks.map((s) => s.close()));
      for (const r of results) {
        if (r.status === 'rejected') {
          this.post({
            type: 'error',
            message: `sink close failed: ${errorText(r.reason)}`,
            fatal: false,
          });
        }
      }
    }
    Atomics.store(this.header, HEADER.STATE, ENGINE_STATE.IDLE);
  }

  /** One frame: pipeline -> sinks -> counter. `scheduled`/`actual` are clock ms. */
  runFrame(scheduled: number, actual: number): void {
    const t0 = this.clock.now();
    this.pipeline.run();

    const frame = ++this.frame;
    const info = this.info;
    info.frame = frame;
    info.dirtyCount = this.pipeline.state.dirtyCount;

    const views = this.views;
    const sinks = this.sinks;
    for (let s = 0; s < sinks.length; s++) {
      const sink = sinks[s] as OutputSink;
      try {
        for (let u = 0; u < views.length; u++) sink.send(u + 1, views[u] as Uint8Array);
        sink.frameEnd?.(info);
      } catch (error) {
        this.sinkErrors++;
        this.lastSinkError = errorText(error);
      }
    }

    Atomics.store(this.header, HEADER.LAST_DIRTY_COUNT, info.dirtyCount);
    // The watchdog watches this counter; it is the last thing a healthy frame does.
    Atomics.add(this.header, HEADER.FRAME_COUNTER, 1);

    this.stats.record(this.clock.now() - t0, actual - scheduled, this.periodMs);

    if (frame % this.heartbeatEvery === 0) this.post({ type: 'heartbeat', frame });
    if (frame % this.statsEvery === 0) this.publishStats();
  }

  private publishStats(): void {
    this.post({
      type: 'stats',
      stats: this.stats.snapshot(this.scheduler.skippedSlots, this.sinkErrors),
    });
    if (this.sinkErrors !== this.reportedSinkErrors) {
      this.reportedSinkErrors = this.sinkErrors;
      this.post({
        type: 'error',
        message: `sink error (${this.sinkErrors} total): ${this.lastSinkError}`,
        fatal: false,
      });
    }
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
