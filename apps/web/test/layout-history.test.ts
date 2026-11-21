import { describe, expect, it, vi } from 'vitest';
import { LAYOUT_HISTORY_LIMIT, LayoutHistory, layoutKey } from '../src/workspace/layout-history.js';
import type { LayoutSnapshot } from '../src/workspace/layout-store.js';

/** A layout with the given panels in one group (and which one is active). */
function layout(panels: string[], active?: string): LayoutSnapshot {
  return {
    dockview: {
      grid: {
        root: {
          type: 'branch',
          data: [{ type: 'leaf', data: { views: panels, id: '1', activeView: active }, size: 100 }],
          size: 100,
        },
        width: 100,
        height: 100,
        orientation: 'HORIZONTAL',
      },
      panels: {},
      activeGroup: '1',
    } as unknown as LayoutSnapshot['dockview'],
    popouts: [],
    savedAt: new Date().toISOString(),
  };
}

const panelsOf = (snapshot: LayoutSnapshot | null): string[] | null => {
  const root = snapshot?.dockview.grid.root as unknown as {
    data: { data: { views: string[] } }[];
  };
  return root?.data[0]?.data.views ?? null;
};

describe('layoutKey', () => {
  it('ignores which tab or group is active, and nothing else', () => {
    expect(layoutKey(layout(['a', 'b'], 'a'))).toBe(layoutKey(layout(['a', 'b'], 'b')));
    expect(layoutKey(layout(['a', 'b']))).not.toBe(layoutKey(layout(['b', 'a'])));
    expect(layoutKey(layout(['a']))).not.toBe(layoutKey(layout(['a', 'b'])));
  });
});

describe('LayoutHistory', () => {
  it('starts with nothing to undo or redo', () => {
    const history = new LayoutHistory();
    expect(history.getState()).toEqual({ canUndo: false, canRedo: false });
    expect(history.undo()).toBeNull();
    expect(history.redo()).toBeNull();
    history.reset(layout(['a']));
    expect(history.getState()).toEqual({ canUndo: false, canRedo: false });
  });

  it('undoes and redoes step by step', () => {
    const history = new LayoutHistory();
    history.reset(layout(['a']));
    expect(history.record(layout(['a', 'b']))).toBe(true);
    expect(history.record(layout(['a', 'b', 'c']))).toBe(true);
    expect(history.getState()).toEqual({ canUndo: true, canRedo: false });

    expect(panelsOf(history.undo())).toEqual(['a', 'b']);
    expect(history.getState()).toEqual({ canUndo: true, canRedo: true });
    expect(panelsOf(history.undo())).toEqual(['a']);
    expect(history.getState()).toEqual({ canUndo: false, canRedo: true });
    expect(history.undo()).toBeNull();

    expect(panelsOf(history.redo())).toEqual(['a', 'b']);
    expect(panelsOf(history.redo())).toEqual(['a', 'b', 'c']);
    expect(history.redo()).toBeNull();
  });

  it('drops the undone steps when a new change is recorded', () => {
    const history = new LayoutHistory();
    history.reset(layout(['a']));
    history.record(layout(['a', 'b']));
    history.undo();
    history.record(layout(['a', 'x']));
    expect(history.getState().canRedo).toBe(false);
    expect(panelsOf(history.undo())).toEqual(['a']);
  });

  it('does not make a step of a layout that only changed its active tab', () => {
    const history = new LayoutHistory();
    history.reset(layout(['a', 'b'], 'a'));
    expect(history.record(layout(['a', 'b'], 'b'))).toBe(false);
    expect(history.getState().canUndo).toBe(false);
  });

  it('keeps the newest active tab for the entry it replaces', () => {
    const history = new LayoutHistory();
    history.reset(layout(['a']));
    history.record(layout(['a', 'b'], 'a'));
    history.record(layout(['a', 'b'], 'b'));
    history.record(layout(['a', 'b', 'c']));
    const back = history.undo() as LayoutSnapshot;
    const group = (
      back.dockview.grid.root as unknown as { data: { data: { activeView: string } }[] }
    ).data[0]?.data;
    expect(group?.activeView).toBe('b');
  });

  it('keeps about 50 steps and forgets the oldest', () => {
    const history = new LayoutHistory();
    history.reset(layout(['p0']));
    for (let i = 1; i <= LAYOUT_HISTORY_LIMIT + 10; i++) history.record(layout([`p${i}`]));
    expect(history.undoSteps).toBe(LAYOUT_HISTORY_LIMIT);
    let last: LayoutSnapshot | null = null;
    for (let i = 0; i < 100; i++) {
      const step = history.undo();
      if (!step) break;
      last = step;
    }
    // The oldest layout still reachable is 50 steps before the newest (p60 -> p10).
    expect(panelsOf(last)).toEqual([`p${10}`]);
  });

  it('honours a custom limit and tells listeners only when the buttons change', () => {
    const history = new LayoutHistory(2);
    const listener = vi.fn();
    history.subscribe(listener);
    history.reset(layout(['a']));
    history.record(layout(['b'])); // undo becomes possible
    history.record(layout(['c'])); // no change to the buttons
    history.record(layout(['d']));
    expect(history.undoSteps).toBe(2);
    expect(listener).toHaveBeenCalledTimes(1);
    history.undo();
    expect(listener).toHaveBeenCalledTimes(2); // redo becomes possible
  });

  it('can be emptied', () => {
    const history = new LayoutHistory();
    history.reset(layout(['a']));
    history.record(layout(['b']));
    history.reset(null);
    expect(history.getState()).toEqual({ canUndo: false, canRedo: false });
    expect(history.undo()).toBeNull();
  });
});
