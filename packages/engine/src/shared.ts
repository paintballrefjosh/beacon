/** DMX512 slots per universe. */
export const CHANNELS_PER_UNIVERSE = 512;

/** Upper bound for `universeCount` (matches the 1..63999 universe range in `@beacon/core`). */
export const MAX_UNIVERSES = 63_999;

/** Highest supported frame rate (DMX512 refresh ceiling for a full universe is ~44 Hz). */
export const MAX_FRAME_RATE_HZ = 44;

/**
 * Layout of the small shared `Int32Array` header that the worker writes and the host reads.
 * The host watchdog relies on `FRAME_COUNTER` alone, so the worker never has to post a
 * message per frame.
 */
export const HEADER = {
  /** Total frames completed, monotonic across worker restarts. Written with `Atomics.add`. */
  FRAME_COUNTER: 0,
  /** One of `ENGINE_STATE`. */
  STATE: 1,
  /** Number of universes that changed in the last frame. */
  LAST_DIRTY_COUNT: 2,
} as const;

/** Number of Int32 slots in the header buffer (room to grow). */
export const HEADER_INTS = 8;

/** Values stored in `HEADER.STATE`. */
export const ENGINE_STATE = {
  IDLE: 0,
  RUNNING: 1,
  STOPPING: 2,
} as const;

/** A read-only typed array view (index writes are rejected by the type checker). */
export type ReadonlyUint8Array = Readonly<Uint8Array>;
