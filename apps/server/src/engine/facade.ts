import type { EngineEvent, OutputConfig } from '@beacon/core';

/** Number of DMX slots in a universe. */
export const DMX_CHANNELS = 512;

/**
 * Engine counters for `engine.stats` and `GET /status`. Values are plain JSON scalars so any
 * engine implementation (fake, in-process, worker-thread host) can report whatever it measures.
 */
export type EngineStats = Readonly<Record<string, number | string | boolean | null>>;

/** Events the server forwards to its log and to `engine.events` WebSocket subscribers. */
export type EngineFacadeEvent = EngineEvent;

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
