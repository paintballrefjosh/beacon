import type { WorkerStats } from './stats.js';
import type { SyntheticLoadConfig } from './synthetic-load.js';

/**
 * Host <-> worker protocol. Everything here must be structured-cloneable.
 * The shared buffers (`SharedArrayBuffer`) travel in {@link WorkerInit} via `workerData`.
 */

/** Configuration after validation and defaulting; this is what crosses into the worker. */
export interface WorkerConfig {
  universeCount: number;
  frameRateHz: number;
  /** Absolute specifier for the sink module (file URL string or package specifier), or null. */
  sinkModule: string | null;
  sinkConfig: unknown;
  /** Post a `heartbeat` every this many frames. */
  heartbeatEveryFrames: number;
  /** Length of the scheduler's precise tail in ms. */
  spinMs: number;
  /** Benchmark-only workload (see `SyntheticLoadStage`); null/absent = off. */
  syntheticLoad?: SyntheticLoadConfig | null;
}

export interface TestChannelState {
  universe: number;
  channel: number;
  value: number;
}

export interface IntensityMaskState {
  universe: number;
  mask: Uint8Array;
}

/** Everything the host mirrors so a restarted worker can resume where the old one stopped. */
export interface EngineState {
  testChannels: TestChannelState[];
  intensityMasks: IntensityMaskState[];
  grandMaster: number;
  blackout: boolean;
}

/** Delivered through `workerData` when the worker is spawned. */
export interface WorkerInit {
  config: WorkerConfig;
  universes: SharedArrayBuffer;
  header: SharedArrayBuffer;
  state: EngineState;
}

/** Test hooks used to exercise the watchdog. Not part of the stable API. */
export type FaultKind = 'throw' | 'exit' | 'stall';

export type HostToWorker =
  | { type: 'setChannel'; universe: number; channel: number; value: number | null }
  | { type: 'setGrandMaster'; level: number }
  | { type: 'setBlackout'; on: boolean }
  | { type: 'setIntensityMask'; universe: number; mask: Uint8Array }
  | { type: 'fault'; kind: FaultKind }
  | { type: 'stop' };

export type WorkerToHost =
  /** Sinks are open and the frame loop is running. */
  | { type: 'ready'; sinkCount: number }
  /** Sent every `heartbeatEveryFrames` frames (not every frame). */
  | { type: 'heartbeat'; frame: number }
  /** About once per second. */
  | { type: 'stats'; stats: WorkerStats }
  /** Payload from a sink's `context.emit`. */
  | { type: 'sink'; payload: unknown }
  | { type: 'error'; message: string; fatal: boolean }
  /** Sinks are closed; the worker is about to exit. */
  | { type: 'stopped' };
