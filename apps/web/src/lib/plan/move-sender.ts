/** One entry of a `fixture.move` call (partial vectors, as the command accepts them). */
export interface MoveEntry {
  id: string;
  position?: { x?: number; y?: number; z?: number };
  rotation?: { x?: number; y?: number; z?: number };
}

export type MoveSend = (moves: MoveEntry[]) => Promise<unknown>;

/** Drag updates go out at about 20 Hz. */
export const MOVE_INTERVAL_MS = 50;

function merge(base: MoveEntry | undefined, next: MoveEntry): MoveEntry {
  if (!base) return { id: next.id, ...cloneVectors(next) };
  const merged: MoveEntry = { id: next.id };
  const position = { ...base.position, ...next.position };
  const rotation = { ...base.rotation, ...next.rotation };
  if (Object.keys(position).length > 0) merged.position = position;
  if (Object.keys(rotation).length > 0) merged.rotation = rotation;
  return merged;
}

function cloneVectors(entry: MoveEntry): Omit<MoveEntry, 'id'> {
  return {
    ...(entry.position ? { position: { ...entry.position } } : {}),
    ...(entry.rotation ? { rotation: { ...entry.rotation } } : {}),
  };
}

/**
 * Sends `fixture.move` batches while a drag is in progress: at most one request in flight and
 * at most one per {@link MOVE_INTERVAL_MS}, always carrying the latest position of every
 * fixture pushed since the previous request. Requests never overtake each other, so the final
 * position (`flush`) is the last one the server sees.
 */
export class MoveSender {
  readonly #send: MoveSend;
  readonly #intervalMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #pending = new Map<string, MoveEntry>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #inFlight: Promise<void> | undefined;
  #lastSentAt = Number.NEGATIVE_INFINITY;
  /** Number of requests sent (tests). */
  sent = 0;

  constructor(
    send: MoveSend,
    options: { intervalMs?: number; onError?: (error: unknown) => void } = {},
  ) {
    this.#send = send;
    this.#intervalMs = options.intervalMs ?? MOVE_INTERVAL_MS;
    this.#onError = options.onError ?? (() => undefined);
  }

  /** Queue the latest positions; they are sent as soon as the rate limit allows. */
  push(moves: readonly MoveEntry[]): void {
    for (const move of moves) this.#pending.set(move.id, merge(this.#pending.get(move.id), move));
    this.#kick();
  }

  /** Send everything pending now and resolve once the server has answered the last request. */
  async flush(): Promise<void> {
    for (;;) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      if (this.#inFlight) {
        await this.#inFlight;
      } else if (this.#pending.size > 0) {
        this.#sendNow();
      } else {
        return;
      }
    }
  }

  /** Forget anything not yet sent (a cancelled drag). */
  cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#pending.clear();
  }

  #kick(): void {
    if (this.#inFlight || this.#timer || this.#pending.size === 0) return;
    const wait = Math.max(0, this.#lastSentAt + this.#intervalMs - Date.now());
    if (wait === 0) {
      this.#sendNow();
    } else {
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        this.#kick();
      }, wait);
    }
  }

  #sendNow(): void {
    const batch = [...this.#pending.values()];
    this.#pending.clear();
    this.#lastSentAt = Date.now();
    this.sent += 1;
    this.#inFlight = this.#send(batch)
      .then(() => undefined)
      .catch((error: unknown) => this.#onError(error))
      .finally(() => {
        this.#inFlight = undefined;
        this.#kick();
      });
  }
}
