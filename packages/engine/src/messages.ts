import type {
  ActorSummary,
  CuelistRuntimeState,
  PlaybackProgram,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';
import type { InputLayerConfig, InputOptions } from './input.js';
import type { WorkerStats } from './stats.js';
import type { SyntheticLoadConfig } from './synthetic-load.js';
import type { CueEvent } from './types.js';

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
  /** External input layer settings (see `InputLayer`); absent = defaults. */
  input?: InputLayerConfig;
}

export interface TestChannelState {
  universe: number;
  channel: number;
  value: number;
}

/**
 * Everything the host mirrors so a restarted worker can resume where the old one stopped.
 *
 * Playback resume semantics: the worker loads `program`, puts every cuelist that was active on
 * its last reported cue **without fading** (fades in flight when the worker died snap to their
 * targets; pending follow/wait timers restart from "now"), re-applies masters, and sets the
 * programmer (all at once, no fade) and parked values. The active cue per list comes from the
 * last `playback` message the worker sent (at most ~100 ms stale).
 */
export interface EngineState {
  testChannels: TestChannelState[];
  grandMaster: number;
  blackout: boolean;
  program: PlaybackProgram | null;
  /** Last reported cuelist states (only `activeCueIndex`/`activeCueId` of active lists are used). */
  cuelists: CuelistRuntimeState[];
  masters: { cuelistId: string; level: number }[];
  programmer: SlotValues | null;
  parked: SlotValues | null;
  /**
   * Programmer effects, compiled against `program`. A restarted worker runs them at full level
   * at once (their phase restarts; tempo-locked ones stay on the beat grid).
   */
  programmerEffects: ProgramEffect[];
  /**
   * Global tempo. `beatPhase` comes from the last `playback` report (at most ~100 ms old, so the
   * beat can be off by that much after a restart).
   */
  tempo: { bpm: number; beatPhase: number };
  /**
   * External input sources that were live (not timed out) on the host: the latest data of each
   * is re-applied to a restarted worker, whose timeout clock restarts. Absent = none.
   */
  inputs?: {
    sourceId: string;
    universe: number;
    data: Uint8Array;
    length: number;
    opts: InputOptions;
  }[];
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
  /**
   * Playback (SPEC §5). Messages are applied in order, at the start of the next frame.
   * `setProgrammer`/`setParked` slot indexes refer to the program loaded **at that point in the
   * message order**; values already held are remapped by slot key when a new program loads.
   */
  | { type: 'loadProgram'; program: PlaybackProgram }
  | { type: 'go'; cuelistId: string; by?: ActorSummary | undefined }
  | { type: 'back'; cuelistId: string; by?: ActorSummary | undefined }
  /** `paused` omitted toggles. */
  | { type: 'pause'; cuelistId: string; paused?: boolean }
  /** `direct: false` for a jump that is normal playback (timecode reaching a cue). */
  | {
      type: 'jump';
      cuelistId: string;
      cueIndex: number;
      by?: ActorSummary | undefined;
      direct?: boolean | undefined;
    }
  /** Put the cuelist on a cue at once, without its fade. */
  | { type: 'restoreCuelist'; cuelistId: string; cueId: string; cueIndex: number }
  | { type: 'release'; cuelistId: string; timeSec?: number; by?: ActorSummary | undefined }
  | { type: 'releaseAll'; timeSec?: number; by?: ActorSummary | undefined }
  | { type: 'setCuelistMaster'; cuelistId: string; level: number }
  | { type: 'setProgrammer'; values: SlotValues; fadeSec: number }
  | { type: 'clearProgrammer'; fadeSec: number }
  /** Replaces the whole parked set. */
  | { type: 'setParked'; values: SlotValues }
  /** Replaces the programmer's effects (see `PlaybackEngine.setProgrammerEffects`). */
  | { type: 'setProgrammerEffects'; effects: ProgramEffect[] }
  | { type: 'setTempo'; bpm: number }
  /** `at`: wall-clock epoch ms of the tap (host `Date.now()`); absent = when applied. */
  | { type: 'tapBeat'; at?: number }
  /**
   * External input (SPEC 8.2): the latest data of one source on one universe. `data` is exactly
   * 512 bytes (a fresh clone); only the first `length` slots are meaningful. See `InputLayer`.
   */
  | {
      type: 'setInput';
      sourceId: string;
      universe: number;
      data: Uint8Array;
      length: number;
      opts: InputOptions;
    }
  /** Remove a source (one universe, or all of them when `universe` is absent). */
  | { type: 'clearInput'; sourceId: string; universe?: number }
  /** Opaque command for the output sinks (`OutputSink.onCommand`), e.g. an RDM transaction. */
  | { type: 'sinkCommand'; payload: unknown }
  /** Ask for the merged values before the masters; answered by `preMaster` after one frame. */
  | { type: 'readPreMaster'; requestId: number }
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
  /**
   * On every cuelist transition or tempo change, and at most 10 Hz while anything is fading,
   * pending or an effect runs.
   */
  | {
      type: 'playback';
      states: CuelistRuntimeState[];
      programVersion: number;
      tempo: { bpm: number; beatPhase: number };
    }
  | ({ type: 'cueEvent' } & CueEvent)
  /** An external input source appeared, or was released after its timeout. */
  | { type: 'input'; kind: 'active' | 'lost'; sourceId: string; universe: number }
  /** A new shared per-slot value buffer (after every program load); `Float32Array` of `slotCount`. */
  | { type: 'slotBuffer'; buffer: SharedArrayBuffer; slotCount: number; programVersion: number }
  /** Answer to `readPreMaster` (see `PlaybackEngine.requestPreMaster`). */
  | { type: 'preMaster'; requestId: number; values: Float32Array; programVersion: number }
  | { type: 'error'; message: string; fatal: boolean }
  /** Sinks are closed; the worker is about to exit. */
  | { type: 'stopped' };
