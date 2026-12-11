import type { SerializedDockview } from 'dockview-react';
import { describe, expect, it, vi } from 'vitest';
import {
  sameArrangement,
  toDocument,
  withPage,
  withSharedId,
} from '../src/workspace/layout-store.js';
import type { LayoutDocument, LayoutSnapshot, LayoutStore } from '../src/workspace/layout-store.js';
import { PageLayouts } from '../src/workspace/page-layouts.js';

/** A two-column dockview: `left` and `right` panels with the given widths. */
function dockview(opts: {
  left?: number;
  right?: number;
  width?: number;
  rightViews?: string[];
  active?: string;
  title?: string;
  params?: Record<string, unknown>;
}): SerializedDockview {
  const { left = 700, right = 300, width = 1000 } = opts;
  return {
    grid: {
      width,
      height: 600,
      orientation: 'HORIZONTAL',
      root: {
        type: 'branch',
        data: [
          { type: 'leaf', size: left, data: { id: '1', views: ['plan'], activeView: 'plan' } },
          {
            type: 'leaf',
            size: right,
            data: {
              id: '2',
              views: opts.rightViews ?? ['programmer'],
              activeView: opts.active ?? (opts.rightViews ?? ['programmer'])[0],
            },
          },
        ],
        size: 600,
      },
    },
    panels: {
      plan: {
        id: 'plan',
        contentComponent: 'plan2d',
        title: opts.title ?? 'Plan',
        params: opts.params ?? {},
      },
      programmer: { id: 'programmer', contentComponent: 'programmer', title: 'Fixture controls' },
      ...(opts.rightViews?.includes('cues')
        ? { cues: { id: 'cues', contentComponent: 'cuelistTabs', title: 'Cuelists' } }
        : {}),
    },
  } as unknown as SerializedDockview;
}

const snapshot = (
  view: SerializedDockview,
  popouts: LayoutSnapshot['popouts'] = [],
): LayoutSnapshot => ({
  dockview: view,
  popouts,
  savedAt: '2026-12-11T10:00:00.000Z',
});
const doc = (view: SerializedDockview): LayoutDocument => withPage(null, '2d', snapshot(view));

describe('sameArrangement (the unsaved-changes test)', () => {
  it('ignores the size of the window, the selected tab, titles and panel settings', () => {
    const base = doc(dockview({}));
    // The window got smaller: same shares of the space.
    expect(sameArrangement(base, doc(dockview({ left: 490, right: 210, width: 700 })))).toBe(true);
    // Another tab selected, a renamed title, a panel setting (the cuelist shown).
    expect(
      sameArrangement(
        doc(dockview({ rightViews: ['programmer', 'cues'], active: 'programmer' })),
        doc(dockview({ rightViews: ['programmer', 'cues'], active: 'cues', title: 'Other' })),
      ),
    ).toBe(true);
    expect(sameArrangement(base, doc(dockview({ params: { tab: 'x' } })))).toBe(true);
    // Which shared layout it came from and the page shown are not part of it.
    expect(sameArrangement(withSharedId(base, 'abc'), { ...base, activePage: '3d' })).toBe(true);
  });

  it('notices moved, added and closed panels, a moved splitter and another screen', () => {
    const base = doc(dockview({}));
    expect(sameArrangement(base, doc(dockview({ rightViews: ['programmer', 'cues'] })))).toBe(
      false,
    );
    expect(sameArrangement(base, doc(dockview({ left: 500, right: 500 })))).toBe(false);
    expect(sameArrangement(base, withPage(base, '2d', null))).toBe(false);
    const screen = { label: 'Side', isPrimary: false, left: 0, top: 0, width: 1, height: 1 };
    const withScreen = withPage(
      base,
      '2d',
      snapshot(dockview({}), [
        { groupId: 'g', bounds: { left: 0, top: 0, width: 1, height: 1 }, screen },
      ]),
    );
    expect(sameArrangement(base, withScreen)).toBe(false);
  });
});

describe('the shared layout a computer has loaded', () => {
  const store = (): LayoutStore & { saved: LayoutDocument[] } => {
    const saved: LayoutDocument[] = [];
    return {
      saved,
      load: () => Promise.resolve({ version: 2, current: null, named: {} }),
      saveCurrent: (_user, layouts) => {
        saved.push(layouts);
        return Promise.resolve();
      },
      saveNamed: () => Promise.resolve(),
      renameNamed: () => Promise.resolve(),
      deleteNamed: () => Promise.resolve(),
      clearCurrent: () => Promise.resolve(),
    };
  };

  it('is remembered in the working layout, survives the next change and is reloaded', async () => {
    const s = store();
    const layouts = new PageLayouts(s, 'u');
    const onChange = vi.fn();
    layouts.onChange(onChange);
    await layouts.adoptShared('shared-1', doc(dockview({})));
    expect(layouts.sharedId).toBe('shared-1');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(s.saved.at(-1)?.sharedId).toBe('shared-1');

    // Arranging a page keeps where it came from; so does the document read back from the server.
    await layouts.record('2d', snapshot(dockview({ left: 500, right: 500 })));
    expect(layouts.sharedId).toBe('shared-1');
    const stored = JSON.parse(JSON.stringify(s.saved.at(-1))) as unknown;
    const reloaded = new PageLayouts(s, 'u');
    reloaded.load({ version: 2, current: toDocument(stored), named: {} });
    expect(reloaded.sharedId).toBe('shared-1');

    await layouts.forgetShared();
    expect(layouts.sharedId).toBeNull();
    expect(layouts.current?.pages['2d']).toBeDefined();
  });
});
