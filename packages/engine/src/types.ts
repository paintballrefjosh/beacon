import type { ActorSummary, CuelistRuntimeState } from '@beacon/core';
import type { InputEvent, InputLayerConfig } from './input.js';
import type { ReadonlyUint8Array } from './shared.js';
import type { SyntheticLoadConfig } from './synthetic-load.js';

export interface EngineConfig {
  /** Number of universes (1-based numbers 1..universeCount). Default 16, max 63999. */
  universeCount?: number;
  /** Frame rate in Hz, 1..44. Default 44. */
  frameRateHz?: number;
  /**
   * Module that exports `createSinks(config, context)` (see `SinkFactory`). A `file:` URL, an
   * absolute path or a package specifier. Omit to run with no sinks.
   */
  sinkModule?: string | URL;
  /** Passed to `createSinks`. Must be structured-cloneable. */
  sinkConfig?: unknown;
  /**
   * Benchmarking only: generate a fade + effect workload on every channel each frame (see
   * `SyntheticLoadStage`). Off by default; it overwrites output data, so never use it for
   * real shows.
   */
  syntheticLoad?: SyntheticLoadConfig;
  /**
   * External input layer (SPEC 8.2): default timeout, release style, whether the Grand Master
   * scales the feed, Beacon's merge priority. See `InputLayer`.
   */
  input?: InputLayerConfig;
  /** Restart the worker if the frame counter does not advance for this long. Default 1000. */
  watchdogTimeoutMs?: number;
  /** Max time for the worker to load, open its sinks and start looping. Default 10000. */
  startupTimeoutMs?: number;
  /**
   * Called every `holdFrameIntervalMs` while the worker is down, with the last good frame
   * (index 0 is universe 1). A future fallback sender uses this to keep refreshing DMX so
   * fixtures never see the stream stop. The arrays are live views of shared memory.
   */
  onHoldFrame?: (universes: readonly ReadonlyUint8Array[]) => void;
  /** Interval for `onHoldFrame`. Default: one frame period. */
  holdFrameIntervalMs?: number;
}

export interface EngineStats {
  /** Whether a healthy worker is currently running the loop. */
  running: boolean;
  /** Total frames produced, monotonic across worker restarts. */
  frames: number;
  frameRateHz: number;
  /** Frame compute time (pipeline + sinks), ms. avg/p50/p99 use a rolling window of recent frames. */
  lastFrameMs: number;
  avgFrameMs: number;
  p50FrameMs: number;
  p99FrameMs: number;
  /** Worst since the current worker started. */
  maxFrameMs: number;
  /** Lateness of frame start versus its deadline, ms. */
  p99JitterMs: number;
  maxJitterMs: number;
  /** Frames that took (or started late by) a full period or more; cumulative across restarts. */
  overruns: number;
  restarts: number;
  /** ms since `start()` resolved the first time (0 when never started). */
  uptimeMs: number;
}

export interface FrameEvent {
  /** Total frames produced so far. */
  frame: number;
}

export interface EngineErrorEvent {
  message: string;
  /** True when the worker is gone (or never came up) because of this error. */
  fatal: boolean;
}

export interface RestartEvent {
  /** Total restarts so far (including this one). */
  restarts: number;
  /** Why the previous worker was replaced. */
  reason: string;
  /** How long the engine was down, ms. */
  downMs: number;
}

export interface SinkMessageEvent {
  payload: unknown;
}

/** A cue started, finished its transition, or was released (cuelist release completed). */
export interface CueEvent {
  kind: 'started' | 'completed' | 'released';
  cuelistId: string;
  cueId: string;
  /** Wall-clock epoch milliseconds. */
  at: number;
  /** Whose command caused it; null when it happened by itself (a follow, a link). */
  by: ActorSummary | null;
  /** The cue was started by Back or by going straight to it, not by GO, a follow or timecode. */
  direct: boolean;
}

/** Cuelist runtime states and tempo, on every transition and at most 10 Hz while anything moves. */
export interface PlaybackEvent {
  states: CuelistRuntimeState[];
  /** `PlaybackProgram.version` the states belong to. */
  programVersion: number;
  /**
   * Global tempo when the report was made: `beatPhase` 0..1 (0 = on the beat). Reported on every
   * tempo change and at most 10 Hz while an effect (or a fade) runs; between reports a UI can
   * extrapolate `beatPhase += dt * bpm / 60`.
   */
  tempo: { bpm: number; beatPhase: number };
}

/**
 * The slot-value buffer changed (a program was loaded). Call `getSlotValues()` again: the old
 * view stops updating.
 */
export interface SlotBufferEvent {
  slotCount: number;
  programVersion: number;
}

export type EngineEvents = {
  /** About every `heartbeatEveryFrames` frames (a few Hz), not every frame. */
  frame: [FrameEvent];
  /** About 1 Hz while the worker is healthy. */
  stats: [EngineStats];
  error: [EngineErrorEvent];
  /** A replacement worker is up and running again. */
  restart: [RestartEvent];
  /** A sink posted a message via `context.emit`. */
  sink: [SinkMessageEvent];
  /** Cuelist states changed (see `PlaybackEvent`). */
  playback: [PlaybackEvent];
  cueEvent: [CueEvent];
  slotBuffer: [SlotBufferEvent];
  /** An external input source appeared or timed out (see `setInput`). */
  input: [InputEvent];
};
