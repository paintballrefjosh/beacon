import { act, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SelectionSync, SelectionSyncHost } from '../src/state/selection-sync.js';
import { fixtureSelection } from '../src/state/selection.js';
import { FakeProgram, renderProgram } from './program-helpers.js';

function memoryStore() {
  let ids: readonly string[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => ids,
    set(next: Iterable<string>) {
      const arr = [...next];
      if (arr.length === ids.length && arr.every((id, i) => id === ids[i])) return;
      ids = arr;
      for (const l of [...listeners]) l();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

describe('SelectionSync', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const store = memoryStore();
    const send = vi.fn((ids: string[]) => Promise.resolve<readonly string[] | undefined>(ids));
    let now = 1000;
    const sync = new SelectionSync({ store, send, debounceMs: 50, quietMs: 300, now: () => now });
    const stop = sync.start();
    return { store, send, sync, stop, advance: (ms: number) => (now += ms) };
  }

  it('coalesces local changes into one selection.set with the latest selection', async () => {
    const { store, send } = setup();
    store.set(['a']);
    store.set(['a', 'b']);
    store.set(['b', 'a', 'c']);
    await vi.advanceTimersByTimeAsync(49);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(['b', 'a', 'c']);
  });

  it('keeps one request in flight and sends the newest selection afterwards', async () => {
    const { store, send } = setup();
    let release: (value: readonly string[]) => void = () => undefined;
    send.mockImplementationOnce(
      () => new Promise<readonly string[]>((resolve) => (release = resolve)),
    );
    store.set(['a']);
    await vi.advanceTimersByTimeAsync(60);
    store.set(['a', 'b']);
    await vi.advanceTimersByTimeAsync(60);
    expect(send).toHaveBeenCalledTimes(1);
    release(['a']);
    await vi.advanceTimersByTimeAsync(10);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(['a', 'b']);
  });

  it('applies a server push to the store without sending it back (no loop)', async () => {
    const { store, send, sync } = setup();
    sync.receive(['x', 'y']);
    expect(store.get()).toEqual(['x', 'y']);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).not.toHaveBeenCalled();
    // A further identical push is a no-op as well.
    sync.receive(['x', 'y']);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).not.toHaveBeenCalled();
    // The user changes it: that does go out, once.
    store.set(['y']);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('ignores server pushes while a local change is waiting, and stale echoes right after it', async () => {
    const { store, send, sync, advance } = setup();
    store.set(['mine']);
    sync.receive(['theirs']); // dirty: ignored
    expect(store.get()).toEqual(['mine']);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).toHaveBeenCalledTimes(1);
    advance(100);
    sync.receive(['older echo']); // inside the quiet window: ignored
    expect(store.get()).toEqual(['mine']);
    advance(500);
    sync.receive(['from another window']);
    expect(store.get()).toEqual(['from another window']);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('can force a server selection (next/prev results) and flushes on demand', async () => {
    const { store, send, sync } = setup();
    store.set(['a', 'b']);
    await sync.flush();
    expect(send).toHaveBeenCalledWith(['a', 'b']);
    sync.receive(['b'], true);
    expect(store.get()).toEqual(['b']);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not retry forever when the server refuses the selection', async () => {
    const { store, send } = setup();
    send.mockResolvedValue(undefined);
    store.set(['ghost']);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('SelectionSyncHost', () => {
  beforeEach(() => fixtureSelection.clear());

  it('mirrors the store to selection.set and applies programmer pushes back', async () => {
    const program = new FakeProgram();
    program.on('selection.set', (input) => ({
      selection: input['fixtureIds'],
      stepping: null,
    }));
    const { socket } = renderProgram(<SelectionSyncHost />, { program });
    await waitFor(() => expect(socket.handlers.get('programmer')?.size).toBe(1));

    act(() => fixtureSelection.set(['f1', 'f2']));
    await waitFor(() => expect(program.callsOf('selection.set')).toHaveLength(1));
    expect(program.callsOf('selection.set')[0]?.input).toEqual({ fixtureIds: ['f1', 'f2'] });

    // The echo of our own change changes nothing and sends nothing.
    act(() =>
      socket.emit('programmer', {
        ...program.programmer,
        selection: ['f1', 'f2'],
      }),
    );
    // Wait out the quiet window, then a push from another window of ours.
    await new Promise((resolve) => setTimeout(resolve, 450));
    act(() =>
      socket.emit('programmer', {
        ...program.programmer,
        selection: ['f2'],
        stepping: { index: 1, total: 2 },
      }),
    );
    await waitFor(() => expect(fixtureSelection.get()).toEqual(['f2']));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(program.callsOf('selection.set')).toHaveLength(1);
  });

  it('starts from the server selection (e.g. after a reload)', async () => {
    const program = new FakeProgram();
    program.programmer = { ...program.programmer, selection: ['kept'] as never };
    renderProgram(<SelectionSyncHost />, { program });
    await waitFor(() => expect(fixtureSelection.get()).toEqual(['kept']));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(program.callsOf('selection.set')).toHaveLength(0);
  });

  it('does not sync for an actor that cannot program', async () => {
    const program = new FakeProgram();
    renderProgram(<SelectionSyncHost />, { program, role: 'operator' });
    act(() => fixtureSelection.set(['f1']));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(program.callsOf('selection.set')).toHaveLength(0);
  });
});
