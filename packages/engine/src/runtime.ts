import type { HostToWorker, WorkerConfig, EngineState, WorkerToHost } from './messages.js';
import { Pipeline } from './pipeline.js';
import { FrameScheduler, systemClock } from './scheduler.js';
import type { SchedulerClock } from './scheduler.js';
import { CHANNELS_PER_UNIVERSE, ENGINE_STATE, HEADER } from './shared.js';
import type { FrameInfo, OutputSink } from './sink.js';
import { FrameStats } from './stats.js';
import { SyntheticLoadStage } from './synthetic-load.js';
import { warmUpPlayback } from './warmup.js';

export interface EngineRuntimeOptions {
  config: Pick<
    WorkerConfig,
    'universeCount' | 'frameRateHz' | 'heartbeatEveryFrames' | 'spinMs' | 'syntheticLoad' | 'input'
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
    warmUpPlayback(); // once per process, before the first frame: see warmup.ts
    this.clock = options.clock ?? systemClock;
    this.post = options.post;
    this.sinks = options.sinks;
    this.periodMs = 1000 / frameRateHz;
    this.heartbeatEvery = Math.max(1, options.config.heartbeatEveryFrames);
    this.statsEvery = Math.max(1, options.statsEveryFrames ?? Math.round(frameRateHz));
    this.header = new Int32Array(options.header);

    const all = new Uint8Array(options.universes);
    this.pipeline = new Pipeline(
      universeCount,
      all,
      {
        onPlayback: (states, programVersion, tempo) => {
          this.post({ type: 'playback', states, programVersion, tempo });
        },
        onCueEvent: (event) => {
          this.post({ type: 'cueEvent', ...event });
        },
        onNotice: (message) => {
          this.post({ type: 'error', message, fatal: false });
        },
        createSlotBuffer: (slotCount, programVersion) => {
          const buffer = new SharedArrayBuffer(
            Math.max(1, slotCount) * Float32Array.BYTES_PER_ELEMENT,
          );
          this.post({ type: 'slotBuffer', buffer, slotCount, programVersion });
          return new Float32Array(buffer, 0, slotCount);
        },
      },
      {
        ...(options.config.input ? { config: options.config.input } : {}),
        onEvent: (event) => {
          this.post({ type: 'input', ...event });
        },
      },
    );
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
    s.grandMaster = state.grandMaster;
    s.blackout = state.blackout;
    for (const input of state.inputs ?? []) {
      s.input.set(input.sourceId, input.universe, input.data.subarray(0, input.length), input.opts);
    }
    const playback = s.playback;
    playback.setTempo(state.tempo.bpm, state.tempo.beatPhase);
    if (state.program) {
      // Queued: applied in order at the first frame. Fades in flight snap (see `EngineState`).
      playback.loadProgram(state.program);
      for (const m of state.masters) playback.setCuelistMaster(m.cuelistId, m.level);
      for (const c of state.cuelists) {
        if (c.activeCueIndex < 0 || c.releasing) continue;
        playback.restoreCuelist({
          cuelistId: c.cuelistId,
          cueId: c.activeCueId,
          cueIndex: c.activeCueIndex,
        });
      }
      if (state.programmer && state.programmer.slots.length > 0) {
        playback.setProgrammer(state.programmer, 0);
      }
      if (state.parked && state.parked.slots.length > 0) playback.setParked(state.parked);
      if (state.programmerEffects.length > 0) {
        playback.setProgrammerEffects(state.programmerEffects, true);
      }
    }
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
      case 'loadProgram':
        s.playback.loadProgram(message.program);
        break;
      case 'go':
        s.playback.go(message.cuelistId, message.by);
        break;
      case 'back':
        s.playback.back(message.cuelistId, message.by);
        break;
      case 'pause':
        s.playback.pause(message.cuelistId, message.paused);
        break;
      case 'jump':
        s.playback.jump(message.cuelistId, message.cueIndex, message.by, message.direct);
        break;
      case 'restoreCuelist':
        s.playback.restoreCuelist({
          cuelistId: message.cuelistId,
          cueId: message.cueId,
          cueIndex: message.cueIndex,
        });
        break;
      case 'release':
        s.playback.release(message.cuelistId, message.timeSec, message.by);
        break;
      case 'releaseAll':
        s.playback.releaseAll(message.timeSec, message.by);
        break;
      case 'setCuelistMaster':
        s.playback.setCuelistMaster(message.cuelistId, message.level);
        break;
      case 'setProgrammer':
        s.playback.setProgrammer(message.values, message.fadeSec);
        break;
      case 'clearProgrammer':
        s.playback.clearProgrammer(message.fadeSec);
        break;
      case 'setParked':
        s.playback.setParked(message.values);
        break;
      case 'setProgrammerEffects':
        s.playback.setProgrammerEffects(message.effects);
        break;
      case 'setTempo':
        s.playback.setTempo(message.bpm);
        break;
      case 'tapBeat':
        s.playback.tapBeat(message.at);
        break;
      case 'setInput':
        s.input.set(
          message.sourceId,
          message.universe,
          message.data.subarray(0, message.length),
          message.opts,
        );
        break;
      case 'clearInput':
        s.input.clear(message.sourceId, message.universe);
        break;
      case 'sinkCommand':
        for (const sink of this.sinks) sink.onCommand?.(message.payload);
        break;
      case 'readPreMaster': {
        const { requestId } = message;
        s.playback.requestPreMaster((reply) => {
          this.post({ type: 'preMaster', requestId, ...reply });
        });
        break;
      }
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
    // Fades use the scheduled (ideal) frame time: uniform steps, independent of jitter.
    this.pipeline.run(scheduled);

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
