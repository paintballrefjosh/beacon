import type { ArtnetRouteTable } from './output-plan.js';
import type {
  ActorSummary,
  CuelistRuntimeState,
  EngineEvent,
  EnttecOutputStatus,
  OutputConfig,
  OutputStatus,
  PlaybackProgram,
  ProgramEffect,
  SlotValues,
} from '@beacon/core';

/** How Art-Net destinations differ from `config` right now (SPEC §8.1.1). Must not throw. */
export type ArtnetRouter = (config: OutputConfig) => ArtnetRouteTable;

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
  /** Whose command caused it; null when it happened by itself (a follow, a link). */
  by: ActorSummary | null;
  /** The cue was started by Back or by going straight to it, not by GO, a follow or timecode. */
  direct: boolean;
}

/** The live merged per-slot values (see `EngineHost.getSlotValues`) of one program version. */
export interface SlotSnapshot {
  /** Normalized 0..1, indexed like `PlaybackProgram.slots`; live (the engine keeps writing). */
  values: Float32Array;
  programVersion: number;
}

/** How an external DMX source merges into Beacon's output (the engine's input layer). */
export interface EngineInputOptions {
  mode: 'htp' | 'ltp' | 'priority';
  /** 0..200, compared with Beacon's own priority in `priority` mode. Default 100. */
  priority?: number;
  /** Silence after which the source is released, ms. */
  timeoutMs?: number;
  applyMasters?: 'none' | 'intensity' | 'all';
}

/** A live external source (one `(sourceId, universe)` pair), for monitors. */
export interface EngineInputInfo {
  sourceId: string;
  universe: number;
  mode: EngineInputOptions['mode'];
  priority: number;
  length: number;
  ageMs: number;
}

/** An Enttec widget's input, read by the engine's sink and merged into `universe`. */
export interface EnttecInputBinding {
  /** The Enttec output (widget) the input is read from. */
  outputId: string;
  /** The Beacon universe its DMX input feeds. */
  universe: number;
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
  /** `by`, here and below, is who asked: it comes back in the cue events this causes. */
  go(cuelistId: string, by?: ActorSummary): void;
  back(cuelistId: string, by?: ActorSummary): void;
  /** Pause (`true`), resume (`false`) or toggle (omitted) a cuelist's transition. */
  pause(cuelistId: string, paused?: boolean): void;
  /** Go to cue `cueIndex` (0-based). `direct: false` when it is normal playback (timecode). */
  jump(cuelistId: string, cueIndex: number, by?: ActorSummary, direct?: boolean): void;
  /** Put a cuelist on a cue at once, without its fade (picking up after a server restart). */
  restoreCuelist(cuelistId: string, cueId: string, cueIndex: number): void;
  release(cuelistId: string, timeSec?: number, by?: ActorSummary): void;
  releaseAll(timeSec?: number, by?: ActorSummary): void;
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
  /**
   * The merged slot values **before the masters** (a copy): cuelists as if their masters were
   * full, programmer and parked values, no Grand Master or Blackout. Computed on request, after
   * the commands sent before the call. Resolves `null` when the engine cannot answer.
   */
  readPreMasterValues(): Promise<SlotSnapshot | null>;
  /** Subscribe to cuelist runtime states. Returns an unsubscribe function. */
  onPlayback(listener: (event: EnginePlaybackEvent) => void): () => void;
  /** Subscribe to cue started/completed/released events. */
  onCueEvent(listener: (event: EngineCueEvent) => void): () => void;

  // ---- external input and USB hardware (SPEC §8.2, §8.3) ----------------------------------

  /**
   * Feed one frame of an external source (a `(sourceId, universe)` pair) into the input merge
   * layer (`data` is 1..512 slots, copied). Call for every received frame; a source that stops is
   * released after `opts.timeoutMs`.
   */
  setInput(sourceId: string, universe: number, data: Uint8Array, opts: EngineInputOptions): void;
  /** Remove a source now (all its universes, or just `universe`). */
  clearInput(sourceId: string, universe?: number): void;
  /** The latest 512 slots a source delivered for a universe (a copy), or null when it is gone. */
  getInputUniverse(sourceId: string, universe: number): Uint8Array | null;
  listInputs(): EngineInputInfo[];
  /**
   * Which Enttec widgets also read DMX input (merged into the given universes). Stored and
   * applied to the sinks the next time they are built: when the engine runs and the list
   * changed, the outputs are reconfigured (make-before-break) so a widget starts or stops
   * reading. Resolves when applied.
   */
  setEnttecInputs(inputs: readonly EnttecInputBinding[]): Promise<void>;
  /** Connection status of the configured Enttec outputs. */
  enttecStatus(): EnttecOutputStatus[];
  /**
   * What each kind of configured output (USB, Art-Net, sACN) is doing right now (SPEC §8.1):
   * sending, idle or in error, with a frame rate. Kinds that are not configured are left out.
   * The same data is in `engine.stats` as flat `output<Kind><Field>` keys.
   */
  outputStatus(): OutputStatus[];
  /** Send an opaque command to the output sinks (RDM on an Enttec widget). */
  sendSinkCommand(payload: unknown): void;
  /**
   * Subscribe to the payloads the sinks post (`enttec-status`, `enttec-input`,
   * `enttec-rdm-reply`, `output-stats`). Returns an unsubscribe function.
   */
  onSinkMessage(listener: (payload: unknown) => void): () => void;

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
  /**
   * Say how discovery and per-port overrides change Art-Net destinations. The engine asks for
   * every configuration it starts, and again on {@link refreshArtnetRoutes}.
   */
  setArtnetRouter?(router: ArtnetRouter): void;
  /** The router's answer changed: take the new destinations without restarting output. */
  refreshArtnetRoutes?(): void;
  /** Subscribe to engine errors and restarts. Returns an unsubscribe function. */
  onEvent?(listener: (event: EngineFacadeEvent) => void): () => void;
}
