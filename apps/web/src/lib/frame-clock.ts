/**
 * Where animation time comes from. Production code uses {@link browserFrameClock}
 * (`Date.now` + `requestAnimationFrame`); tests pass a manual clock, so an animation can be
 * stepped frame by frame without waiting.
 */
export interface FrameClock {
  /** Milliseconds (wall clock; shared with the tempo clock). */
  now(): number;
  /** Call `callback` on the next frame; returns a handle for {@link FrameClock.cancel}. */
  request(callback: (now: number) => void): number;
  cancel(handle: number): void;
}

export const browserFrameClock: FrameClock = {
  now: () => Date.now(),
  request: (callback) => requestAnimationFrame(() => callback(Date.now())),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/** A clock that only moves when told to (tests). `tick(ms)` advances time and runs one frame. */
export class ManualFrameClock implements FrameClock {
  time = 0;
  #next = 1;
  readonly #pending = new Map<number, (now: number) => void>();

  now(): number {
    return this.time;
  }
  request(callback: (now: number) => void): number {
    const handle = this.#next++;
    this.#pending.set(handle, callback);
    return handle;
  }
  cancel(handle: number): void {
    this.#pending.delete(handle);
  }
  get pending(): number {
    return this.#pending.size;
  }
  /** Advance `ms` and run the frame callbacks that were waiting. */
  tick(ms = 16): void {
    this.time += ms;
    const callbacks = [...this.#pending.values()];
    this.#pending.clear();
    for (const callback of callbacks) callback(this.time);
  }
}
