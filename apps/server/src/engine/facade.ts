import type {
  CuelistRuntimeState,
  EngineEvent,
  OutputConfig,
  PlaybackProgram,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';

/** Number of DMX slots in a universe. */
export const DMX_CHANNELS = 512;

/**
 * Engine counters for `engine.stats` and `GET /status`. Values are plain JSON scalars so any
 * engine implementation (fake, in-process, worker-thread host) can report whatever it measures.
 */
export type EngineStats = Readonly<Record<string, number | string | boolean | null>>;

/** Events the server forwards to its log and to `engine.events` WebSocket subscribers. */
export type EngineFacadeEvent = EngineEvent;

/** Cuelist runtime states: on every transition and at most 10 Hz while something moves. */
export interface EnginePlaybackEvent {
  states: CuelistRuntimeState[];
  /** `PlaybackProgram.version` the states belong to. */
  programVersion: number;
  /** The global tempo as of this report (SPEC §6). */
  tempo: EngineTempo;
}

/** The global tempo: `beatPhase` is the position in the current beat, 0..1 (0 on the beat). */
export interface EngineTempo {
  bpm: number;
  beatPhase: number;
}

/** A cue started, completed its transition, or was released. */
export interface EngineCueEvent {
  kind: 'started' | 'completed' | 'released';
  cuelistId: string;
  cueId: string;
  /** Epoch milliseconds. */
  at: number;
}

/** The live merged per-slot values (see `EngineHost.getSlotValues`) of one program version. */
export interface SlotSnapshot {
  /** Normalized 0..1, indexed like `PlaybackProgram.slots`; live (the engine keeps writing). */
  values: Float32Array;
  programVersion: number;
}

/**
 * The slice of the DMX engine the server needs. `RealEngine` adapts `@beacon/engine`'s
 * `EngineHost` to it; `FakeEngine` is the in-memory stand-in used by tests.
 *
 * Universe and channel numbers are 1-based (as in `@beacon/core`).
 */
export interface EngineFacade {
  /** Force a raw channel to `value` (0-255) over everything else, or release it with `null`. */
  setChannel(universe: number, channel: number, value: number | null): void;
  /** Grand Master level, 0..1. */
  setGrandMaster(level: number): void;
  setBlackout(on: boolean): void;
  stats(): EngineStats;
  /** The current output of a universe: 512 bytes (a copy; callers may keep it). */
  getUniverse(universe: number): Uint8Array;

  // ---- playback (SPEC §5) ------------------------------------------------------------------
  //
  // Commands are applied by the engine at the start of its next frame. The server keeps the
  // program and the programmer/parked values; after `loadProgram` it re-sends them compiled
  // against the new program (slot indexes change). Implementations mirror their control state
  // (program, masters, programmer, parked) so it survives a worker restart or a reconfiguration.

  /** Load a compiled program. Active cuelists stay on the same cue id (snapping). */
  loadProgram(program: PlaybackProgram): void;
  go(cuelistId: string): void;
  back(cuelistId: string): void;
  /** Go to cue `cueIndex` (0-based index into the cuelist's cues). */
  jump(cuelistId: string, cueIndex: number): void;
  release(cuelistId: string, timeSec?: number): void;
  releaseAll(timeSec?: number): void;
  setCuelistMaster(cuelistId: string, level: number): void;
  /** Merge sparse programmer values (slot indexes of the loaded program); fades in. */
  setProgrammer(values: SlotValues, fadeSec?: number): void;
  /** Fade the whole programmer out. */
  clearProgrammer(fadeSec?: number): void;
  /** Replace the parked set (empty = unpark all). */
  setParked(values: SlotValues): void;
  /**
   * Replace the programmer layer's effects (compiled against the loaded program; effects with
   * the same id keep running). `[]` removes them all. Like programmer values, the server
   * re-sends them after every `loadProgram`.
   */
  setProgrammerEffects(effects: readonly ProgramEffect[]): void;
  /** Global tempo in BPM (1..999). Tempo-mode effects follow it without a phase jump. */
  setTempo(bpm: number): void;
  /**
   * Tap tempo: `at` is the epoch milliseconds of the tap (default now). The engine averages the
   * last taps and makes the tap a downbeat.
   */
  tap(at?: number): void;
  /** The tempo as the engine last reported it (or as set). */
  getTempo(): EngineTempo;
  /** The live slot values, or null before a program is loaded. */
  getSlotValues(): SlotSnapshot | null;
  /** Subscribe to cuelist runtime states. Returns an unsubscribe function. */
  onPlayback(listener: (event: EnginePlaybackEvent) => void): () => void;
  /** Subscribe to cue started/completed/released events. */
  onCueEvent(listener: (event: EngineCueEvent) => void): () => void;

  // ---- lifecycle (optional: the server calls these when present) ----------------------------

  /**
   * Start producing output with the persisted output configuration. The server calls it once
   * when it is ready and logs (does not crash on) a rejection, so the API stays up for the
   * Admin to fix the configuration.
   */
  start?(outputs: OutputConfig): Promise<void>;
  /** Stop gracefully (sACN sends stream-terminated packets). Called when the server closes. */
  stop?(): Promise<void>;
  /**
   * Apply a new output configuration to the running engine. Rejects, leaving the previous
   * configuration running, if the new one cannot be applied.
   */
  applyOutputConfig?(outputs: OutputConfig): Promise<void>;
  /** Subscribe to engine errors and restarts. Returns an unsubscribe function. */
  onEvent?(listener: (event: EngineFacadeEvent) => void): () => void;
}
