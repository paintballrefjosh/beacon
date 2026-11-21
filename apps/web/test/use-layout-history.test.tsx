import { act, renderHook } from '@testing-library/react';
import type { DockviewApi } from 'dockview-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_DEBOUNCE_MS, useLayoutHistory } from '../src/workspace/use-layout-history.js';

/** The slice of the dockview API the hook uses, with the events fired by hand. */
class FakeDockview {
  views: string[] = ['patch'];
  readonly restored: unknown[] = [];
  readonly listeners = new Map<string, Set<() => void>>();
  popoutRestorationPromise = Promise.resolve();

  toJSON() {
    return {
      grid: {
        root: { type: 'branch', data: [{ type: 'leaf', data: { views: [...this.views] } }] },
        width: 1000,
        height: 600,
        orientation: 'HORIZONTAL',
      },
      panels: {},
    };
  }
  fromJSON(json: ReturnType<FakeDockview['toJSON']>) {
    this.restored.push(json);
    const leaf = (json.grid.root.data[0] as { data: { views: string[] } }).data;
    this.views = [...leaf.views];
    // dockview reports a layout it loaded, too.
    this.fire('layout');
  }
  getPopouts() {
    return [];
  }
  private on(name: string) {
    return (listener: () => void) => {
      const set = this.listeners.get(name) ?? new Set();
      set.add(listener);
      this.listeners.set(name, set);
      return { dispose: () => set.delete(listener) };
    };
  }
  onDidLayoutChange = this.on('layout');
  onDidMaximizedGroupChange = this.on('maximize');
  onDidAddPopoutGroup = this.on('popout');
  onDidRemovePopoutGroup = this.on('popout-removed');
  onDidPopoutGroupPositionChange = this.on('popout-position');
  onDidPopoutGroupSizeChange = this.on('popout-size');
  fire(name: string) {
    for (const listener of this.listeners.get(name) ?? []) listener();
  }
  /** A user change: set the panels and fire the event dockview would. */
  change(views: string[], event = 'layout') {
    this.views = views;
    this.fire(event);
  }
  asApi() {
    return this as unknown as DockviewApi;
  }
}

/** Let the captures (async, they ask for screens) settle. */
const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(enabled = true) {
  const dock = new FakeDockview();
  const hook = renderHook(({ on }) => useLayoutHistory(dock.asApi(), on), {
    initialProps: { on: enabled },
  });
  return { dock, hook };
}

describe('useLayoutHistory', () => {
  it('records a change after it has been still, and undoes and redoes it', async () => {
    const { dock, hook } = setup();
    await flush();
    expect(hook.result.current.canUndo).toBe(false);

    dock.change(['patch', 'shows']);
    await wait(HISTORY_DEBOUNCE_MS + 10);
    expect(hook.result.current.canUndo).toBe(true);

    await act(() => hook.result.current.undo());
    expect(dock.views).toEqual(['patch']);
    expect(hook.result.current.canRedo).toBe(true);
    await act(() => hook.result.current.redo());
    expect(dock.views).toEqual(['patch', 'shows']);
  });

  it('makes one step of a burst of changes, like a resize drag', async () => {
    const { dock, hook } = setup();
    await flush();
    for (let i = 0; i < 30; i++) {
      dock.change(['patch', `p${i}`], 'layout');
      await wait(10);
    }
    await wait(HISTORY_DEBOUNCE_MS + 10);
    await act(() => hook.result.current.undo());
    expect(dock.views).toEqual(['patch']);
    expect(hook.result.current.canUndo).toBe(false);
  });

  it('undo straight after a change still takes that change back', async () => {
    const { dock, hook } = setup();
    await flush();
    dock.change(['patch', 'shows']);
    await wait(50); // not yet recorded
    expect(hook.result.current.canUndo).toBe(false);
    await act(() => hook.result.current.undo());
    expect(dock.views).toEqual(['patch']);
  });

  it('does not count the events of its own restore as changes', async () => {
    const { dock, hook } = setup();
    await flush();
    dock.change(['patch', 'shows']);
    await wait(HISTORY_DEBOUNCE_MS + 10);
    await act(() => hook.result.current.undo());
    await wait(HISTORY_DEBOUNCE_MS + 200);
    // The undone step is still there to redo.
    expect(hook.result.current.canRedo).toBe(true);
  });

  it('listens to maximize, float and pop-out events too', async () => {
    for (const event of [
      'maximize',
      'popout',
      'popout-removed',
      'popout-position',
      'popout-size',
    ]) {
      const { dock, hook } = setup();
      await flush();
      dock.change(['patch', 'x'], event);
      await wait(HISTORY_DEBOUNCE_MS + 10);
      expect(hook.result.current.canUndo, event).toBe(true);
      hook.unmount();
    }
  });

  it('does nothing while disabled (loading or locked) and starts over when enabled', async () => {
    const { dock, hook } = setup(false);
    await flush();
    expect(dock.listeners.size).toBe(0);
    dock.change(['patch', 'shows']);
    await wait(HISTORY_DEBOUNCE_MS + 10);
    expect(hook.result.current.canUndo).toBe(false);
    await act(() => hook.result.current.undo());
    expect(dock.restored).toHaveLength(0);

    hook.rerender({ on: true });
    await flush();
    dock.change(['patch', 'shows', 'x']);
    await wait(HISTORY_DEBOUNCE_MS + 10);
    expect(hook.result.current.canUndo).toBe(true);

    // Locked again: the history is gone and the buttons are off.
    hook.rerender({ on: false });
    expect(hook.result.current.canUndo).toBe(false);
  });

  it('reports a layout it cannot restore', async () => {
    const dock = new FakeDockview();
    const onError = vi.fn();
    const hook = renderHook(() => useLayoutHistory(dock.asApi(), true, { onError }));
    await flush();
    dock.change(['patch', 'shows']);
    await wait(HISTORY_DEBOUNCE_MS + 10);
    dock.fromJSON = () => {
      throw new Error('bad layout');
    };
    await act(() => hook.result.current.undo());
    expect(onError).toHaveBeenCalledOnce();
  });
});
