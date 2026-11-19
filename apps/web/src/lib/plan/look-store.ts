import type { FixtureStateEvent } from '@beacon/core';
import { lookOf } from './visual.js';
import type { FixtureLook, VisualInput } from './visual.js';

type Listener = () => void;

/**
 * The visual state of every fixture, kept outside React so a `state:fixtures` stream of 30 Hz
 * never re-renders a component: the stream (Live) or a fetched cue state (Preview) writes
 * here, and the plan canvas listens and redraws on its own requestAnimationFrame.
 *
 * `state:fixtures` events are either **full** (every fixture; the program version they belong
 * to) or **deltas** (only fixtures that changed since the last event). A delta is merged into
 * what is known; one that belongs to another program version than the last full event is
 * stale and dropped (the server sends a new full event when the program changes).
 */
export class FixtureLookStore {
  #looks = new Map<string, FixtureLook>();
  #version: number | null = null;
  readonly #listeners = new Set<Listener>();
  /** Bumped on every change; lets readers cheaply tell whether anything moved. */
  revision = 0;

  get(id: string): FixtureLook | undefined {
    return this.#looks.get(id);
  }

  get size(): number {
    return this.#looks.size;
  }

  /** Program version of the last full event (`null` before one arrived, or for previews). */
  get programVersion(): number | null {
    return this.#version;
  }

  ids(): IterableIterator<string> {
    return this.#looks.keys();
  }

  /**
   * Apply a `state:fixtures` event. Returns `false` when it was ignored (a delta before any
   * full event, or for another program version).
   */
  applyEvent(event: FixtureStateEvent): boolean {
    if (event.full) {
      const next = new Map<string, FixtureLook>();
      for (const visual of event.fixtures) next.set(visual.fixtureId, lookOf(visual));
      this.#looks = next;
      this.#version = event.programVersion;
      this.#changed();
      return true;
    }
    if (this.#version === null || this.#version !== event.programVersion) return false;
    if (event.fixtures.length === 0) return true;
    for (const visual of event.fixtures) this.#looks.set(visual.fixtureId, lookOf(visual));
    this.#changed();
    return true;
  }

  /** Replace everything with a complete set (a Preview fetched from the server). */
  replaceAll(visuals: readonly VisualInput[], programVersion: number | null = null): void {
    const next = new Map<string, FixtureLook>();
    for (const visual of visuals) next.set(visual.fixtureId, lookOf(visual));
    this.#looks = next;
    this.#version = programVersion;
    this.#changed();
  }

  /**
   * Replace the looks of the given fixtures and keep every other one (an animated preview
   * updates only the fixtures its effects drive). Notifies once.
   */
  merge(visuals: readonly VisualInput[]): void {
    if (visuals.length === 0) return;
    for (const visual of visuals) this.#looks.set(visual.fixtureId, lookOf(visual));
    this.#changed();
  }

  /** Forget everything: every fixture draws as dark/static. */
  clear(): void {
    if (this.#looks.size === 0 && this.#version === null) return;
    this.#looks = new Map();
    this.#version = null;
    this.#changed();
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    this.revision++;
    for (const listener of this.#listeners) listener();
  }
}
