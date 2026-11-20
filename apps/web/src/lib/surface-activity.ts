import { anyChannelKey, controlKey, eventLevel } from './surfaces.js';

/** The latest event of one control: when it happened and its level (0..1). */
export interface ControlActivity {
  stamp: number;
  level: number;
}

type Listener = () => void;

/**
 * Where live `input` events of the `surfaces` topic land. Components read one control (or one
 * surface) with `useSyncExternalStore`, so a pad that is pressed re-renders alone, not the whole
 * panel, even at 20 events a second. Each event replaces the stored object, which is what makes
 * "something just happened" visible to a subscriber.
 */
export class SurfaceActivity {
  readonly #surfaces = new Map<string, number>();
  readonly #controls = new Map<string, ControlActivity>();
  readonly #listeners = new Set<Listener>();
  #clock = 0;

  record(
    surfaceId: string,
    input: { kind: string; channel?: number; number?: number; address?: string; value: number },
  ): void {
    // A strictly increasing stamp, even for two events in the same millisecond.
    this.#clock = Math.max(this.#clock + 1, Date.now());
    const activity: ControlActivity = { stamp: this.#clock, level: eventLevel(input.value) };
    this.#surfaces.set(surfaceId, this.#clock);
    this.#controls.set(`${surfaceId}|${controlKey(input)}`, activity);
    this.#controls.set(`${surfaceId}|${anyChannelKey(input)}`, activity);
    for (const listener of [...this.#listeners]) listener();
  }

  /** Stamp of the surface's latest input (0 if none yet). */
  surface(surfaceId: string): number {
    return this.#surfaces.get(surfaceId) ?? 0;
  }

  control(surfaceId: string, key: string): ControlActivity | undefined {
    return this.#controls.get(`${surfaceId}|${key}`);
  }

  readonly subscribe = (listener: Listener): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
}
