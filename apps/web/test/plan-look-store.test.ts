import { describe, expect, it, vi } from 'vitest';
import { FixtureLookStore } from '../src/lib/plan/look-store.js';
import type { VisualInput } from '../src/lib/plan/visual.js';

const v = (id: string, intensity: number, extra: Record<string, unknown> = {}) =>
  ({
    fixtureId: id,
    intensity,
    color: { r: 1, g: 1, b: 1 },
    ...extra,
  }) as VisualInput;

describe('FixtureLookStore', () => {
  it('starts empty', () => {
    const store = new FixtureLookStore();
    expect(store.size).toBe(0);
    expect(store.programVersion).toBeNull();
    expect(store.get('a')).toBeUndefined();
  });

  it('replaces everything on a full event', () => {
    const store = new FixtureLookStore();
    store.applyEvent({ programVersion: 3, full: true, fixtures: [v('a', 1), v('b', 0.5)] });
    expect(store.size).toBe(2);
    expect(store.programVersion).toBe(3);
    expect(store.get('b')?.intensity).toBe(0.5);
    // A later full event forgets fixtures it does not list.
    store.applyEvent({ programVersion: 3, full: true, fixtures: [v('a', 0)] });
    expect(store.size).toBe(1);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')?.alpha).toBe(0);
  });

  it('merges a delta into the known state', () => {
    const store = new FixtureLookStore();
    store.applyEvent({ programVersion: 1, full: true, fixtures: [v('a', 1), v('b', 0.5)] });
    const b = store.get('b');
    expect(store.applyEvent({ programVersion: 1, full: false, fixtures: [v('a', 0.2)] })).toBe(
      true,
    );
    expect(store.get('a')?.intensity).toBe(0.2);
    // Untouched fixtures keep the very same object (cheap change detection for readers).
    expect(store.get('b')).toBe(b);
    expect(store.size).toBe(2);
  });

  it('adds a fixture that only appears in a delta', () => {
    const store = new FixtureLookStore();
    store.applyEvent({ programVersion: 1, full: true, fixtures: [v('a', 1)] });
    store.applyEvent({
      programVersion: 1,
      full: false,
      fixtures: [v('m', 1, { pan: 0.5, tilt: 0.5 })],
    });
    expect(store.get('m')?.pan).toBe(0.5);
  });

  it('drops a delta before any full event or from another program version', () => {
    const store = new FixtureLookStore();
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.applyEvent({ programVersion: 1, full: false, fixtures: [v('a', 1)] })).toBe(false);
    expect(store.size).toBe(0);
    store.applyEvent({ programVersion: 2, full: true, fixtures: [v('a', 0)] });
    listener.mockClear();
    expect(store.applyEvent({ programVersion: 1, full: false, fixtures: [v('a', 1)] })).toBe(false);
    expect(store.get('a')?.intensity).toBe(0);
    expect(listener).not.toHaveBeenCalled();
  });

  it('notifies listeners once per event, bumps the revision, and unsubscribes', () => {
    const store = new FixtureLookStore();
    const listener = vi.fn();
    const off = store.subscribe(listener);
    store.applyEvent({ programVersion: 1, full: true, fixtures: [v('a', 1), v('b', 1)] });
    expect(listener).toHaveBeenCalledTimes(1);
    const revision = store.revision;
    store.applyEvent({
      programVersion: 1,
      full: false,
      fixtures: [v('a', 0), v('b', 0)],
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(store.revision).toBe(revision + 1);
    // An empty delta changes nothing and stays silent.
    store.applyEvent({ programVersion: 1, full: false, fixtures: [] });
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    store.applyEvent({ programVersion: 1, full: true, fixtures: [] });
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('replaceAll and clear', () => {
    const store = new FixtureLookStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.replaceAll([v('a', 1)], 7);
    expect(store.programVersion).toBe(7);
    expect(listener).toHaveBeenCalledTimes(1);
    store.clear();
    expect(store.size).toBe(0);
    expect(store.programVersion).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    // Clearing an empty store is silent.
    store.clear();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
