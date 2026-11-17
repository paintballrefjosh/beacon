/** Number of DMX slots in a universe. */
export const DMX_CHANNELS = 512;

/**
 * Engine counters for `engine.stats` and `GET /status`. Values are plain JSON scalars so any
 * engine implementation (fake, in-process, worker-thread host) can report whatever it measures.
 */
export type EngineStats = Readonly<Record<string, number | string | boolean | null>>;

/**
 * The slice of the DMX engine the server needs in M1. `@beacon/engine`'s `EngineHost` exposes the
 * same methods, so the real engine plugs in without touching the server.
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
}
