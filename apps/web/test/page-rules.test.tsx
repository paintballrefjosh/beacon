import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { DockviewReact } from 'dockview-react';
import type { DockviewApi } from 'dockview-react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { IDockviewPanelHeaderProps } from 'dockview-react';
import { getPanel } from '../src/panels/registry.js';
import type { PanelDefinition } from '../src/panels/panel-definition.js';
import { PAGE_LAYOUTS } from '../src/workspace/default-layouts.js';
import {
  applyLayoutSpec,
  captureSnapshot,
  ensureMainPanel,
  restoreSnapshot,
  syncBareCuelists,
} from '../src/workspace/layout-manager.js';
import {
  buildMovedPanelComponents,
  MainPanelContext,
  PanelTab,
} from '../src/workspace/panel-host.js';
import { useLayoutHistory } from '../src/workspace/use-layout-history.js';
import { PAGES, getPage } from '../src/workspace/pages.js';

beforeAll(() => {
  // jsdom has no layout engine: dockview only needs the observer to exist.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
});

afterEach(() => {
  document.body.innerHTML = '';
});

const COMPONENTS = buildMovedPanelComponents([
  'plan2d',
  'visualizer3d',
  'surfaces',
  'patch',
  'library',
  'cuelistTabs',
  'programmer',
  'playback',
  'outputMonitor',
  'clock',
]);

async function mountDockview(): Promise<DockviewApi> {
  let api: DockviewApi | null = null;
  render(
    <div style={{ width: 800, height: 600 }}>
      <DockviewReact
        components={COMPONENTS}
        onReady={(event) => {
          api = event.api;
        }}
      />
    </div>,
  );
  await waitFor(() => expect(api).not.toBeNull());
  return api as unknown as DockviewApi;
}

const title = (definition: PanelDefinition) => definition.id;
const allowed = () => true;
const componentsIn = (api: DockviewApi) => api.panels.map((panel) => panel.api.component).sort();

describe('the main panel of a page', () => {
  it('has no close button in its tab, while other panels keep theirs', () => {
    const tabProps = (component: string) =>
      ({
        api: {
          component,
          title: component,
          close: vi.fn(),
          onDidTitleChange: () => ({ dispose: () => undefined }),
        },
      }) as unknown as IDockviewPanelHeaderProps;
    const { unmount } = render(
      <MainPanelContext.Provider value="plan2d">
        <PanelTab {...tabProps('plan2d')} />
      </MainPanelContext.Provider>,
    );
    expect(screen.queryByRole('button', { name: 'Close panel' })).toBeNull();
    unmount();
    render(
      <MainPanelContext.Provider value="plan2d">
        <PanelTab {...tabProps('clock')} />
      </MainPanelContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeInTheDocument();
  });

  it('has a close button on a page with no main panel (Custom)', () => {
    render(
      <MainPanelContext.Provider value={null}>
        <PanelTab
          {...({
            api: {
              component: 'plan2d',
              title: 'plan2d',
              close: vi.fn(),
              onDidTitleChange: () => ({ dispose: () => undefined }),
            },
          } as unknown as IDockviewPanelHeaderProps)}
        />
      </MainPanelContext.Provider>,
    );
    expect(screen.getByRole('button', { name: 'Close panel' })).toBeInTheDocument();
  });

  it('is put back when a stored layout does not have it', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'clock', component: 'clock', title: 'Clock' });
    expect(componentsIn(api)).toEqual(['clock']);
    expect(ensureMainPanel(api, 'plan2d', title, allowed)).toBe(true);
    expect(componentsIn(api)).toEqual(['clock', 'plan2d']);
    // It joins the active group as a tab: the arrangement the user made is otherwise untouched.
    expect(api.groups.length).toBe(1);
  });

  it('is put back when something closes it, and only then', async () => {
    const api = await mountDockview();
    applyLayoutSpec(api, [{ panel: 'visualizer3d' }, { panel: 'clock' }], title);
    expect(ensureMainPanel(api, 'visualizer3d', title, allowed)).toBe(false);
    api.getPanel('visualizer3d')?.api.close();
    expect(componentsIn(api)).not.toContain('visualizer3d');
    expect(ensureMainPanel(api, 'visualizer3d', title, allowed)).toBe(true);
    expect(componentsIn(api)).toContain('visualizer3d');
    expect(ensureMainPanel(api, 'visualizer3d', title, allowed)).toBe(false);
  });

  it('is put back into an empty workspace', async () => {
    const api = await mountDockview();
    expect(ensureMainPanel(api, 'surfaces', title, allowed)).toBe(true);
    expect(componentsIn(api)).toEqual(['surfaces']);
  });

  it('is not added on Custom, nor for a user who may not use it, nor when it does not exist', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'clock', component: 'clock', title: 'Clock' });
    expect(ensureMainPanel(api, null, title, allowed)).toBe(false);
    expect(ensureMainPanel(api, 'surfaces', title, () => false)).toBe(false);
    expect(ensureMainPanel(api, 'noSuchPanel', title, allowed)).toBe(false);
    expect(componentsIn(api)).toEqual(['clock']);
  });

  it('is registered, with a permission, for every page that names one', () => {
    for (const page of PAGES) {
      if (!page.mainPanel) continue;
      expect(getPanel(page.mainPanel)?.permission).not.toBeUndefined();
      expect(getPanel(page.mainPanel)?.singleton).toBe(true);
    }
  });
});

describe('the Cuelists panel without a dockview header (2D and 3D)', () => {
  async function planPage(): Promise<DockviewApi> {
    const api = await mountDockview();
    applyLayoutSpec(api, PAGE_LAYOUTS['2d'], title);
    return api;
  }
  const cuelistsGroup = (api: DockviewApi) =>
    api.panels.find((panel) => panel.api.component === 'cuelistTabs')?.group;

  it('hides the header while the Cuelists panel is alone in its group', async () => {
    const api = await planPage();
    expect(cuelistsGroup(api)?.header.hidden).toBe(false);
    expect(syncBareCuelists(api, true)).toBe(1);
    expect(cuelistsGroup(api)?.header.hidden).toBe(true);
    // Other groups keep theirs.
    for (const group of api.groups) {
      if (group !== cuelistsGroup(api)) expect(group.header.hidden).toBe(false);
    }
    // Nothing changes the second time.
    expect(syncBareCuelists(api, true)).toBe(0);
  });

  it('brings the header back when another panel joins the group, and hides it when it leaves', async () => {
    const api = await planPage();
    syncBareCuelists(api, true);
    const group = cuelistsGroup(api);
    api.addPanel({
      id: 'clock',
      component: 'clock',
      title: 'Clock',
      position: { referencePanel: 'cuelistTabs', direction: 'within' },
    });
    expect(syncBareCuelists(api, true)).toBe(1);
    expect(group?.header.hidden).toBe(false);
    api.getPanel('clock')?.api.moveTo({
      group: api.getPanel('plan2d')?.group ?? api.groups[0]!,
      position: 'center',
    });
    expect(syncBareCuelists(api, true)).toBe(1);
    expect(cuelistsGroup(api)?.header.hidden).toBe(true);
  });

  it('shows every header when the page does not use the rule (Custom, Patch, Consoles)', async () => {
    const api = await planPage();
    syncBareCuelists(api, true);
    expect(syncBareCuelists(api, false)).toBe(1);
    expect(cuelistsGroup(api)?.header.hidden).toBe(false);
  });

  it('comes back hidden from a saved layout, and the rule overrides a stale saved flag', async () => {
    const api = await planPage();
    syncBareCuelists(api, true);
    const snapshot = await captureSnapshot(api, '2d');
    expect(JSON.stringify(snapshot.dockview)).toContain('"hideHeader":true');
    expect(snapshot.page).toBe('2d');

    document.body.innerHTML = '';
    const loaded = await mountDockview();
    await restoreSnapshot(loaded, snapshot);
    expect(cuelistsGroup(loaded)?.header.hidden).toBe(true);
    // The same layout opened on a page without the rule shows its header again.
    syncBareCuelists(loaded, false);
    expect(cuelistsGroup(loaded)?.header.hidden).toBe(false);
  });

  it('is only used by the 2D and 3D pages', () => {
    expect(getPage('2d').bareCuelists).toBe(true);
    expect(getPage('3d').bareCuelists).toBe(true);
    for (const id of ['patch', 'consoles', 'custom'] as const) {
      expect(getPage(id).bareCuelists).toBe(false);
    }
  });
});

describe('the default layouts as dockview builds them', () => {
  /** A workspace that reports a size, so that ratios turn into pixels. */
  function sizedStub() {
    const added: Array<Record<string, unknown>> = [];
    const groupHeights = new Map<string, number>();
    const api = {
      width: 1000,
      height: 800,
      panels: [] as Array<{ id: string }>,
      clear: vi.fn(),
      getPanel: (id: string) => {
        const known = added.find((options) => options['id'] === id);
        if (!known) return undefined;
        return {
          group: { api: { width: api.width, height: groupHeights.get(id) ?? 800 } },
        };
      },
      addPanel: (options: Record<string, unknown>) => {
        added.push(options);
        api.panels.push({ id: String(options['id']) });
        // A panel added "above" takes its share of the reference's height.
        const position = options['position'] as { referencePanel?: string } | undefined;
        const height = options['initialHeight'];
        if (position?.referencePanel && typeof height === 'number') {
          groupHeights.set(position.referencePanel, 800 - height);
        }
      },
    };
    return { api: api as unknown as DockviewApi, added };
  }

  it('2D: a right column of 25% of the width, the cuelists 36% of the height above the plan', () => {
    const { api, added } = sizedStub();
    applyLayoutSpec(api, PAGE_LAYOUTS['2d'], title);
    const byId = (id: string) => added.find((options) => options['id'] === id);
    expect(byId('plan2d')).toBeDefined();
    expect(byId('programmer')?.['initialWidth']).toBe(250);
    expect(byId('cuelistTabs')?.['initialHeight']).toBe(288);
    // The masters sit under the programmer, 38% of its column.
    expect(byId('playback')?.['initialHeight']).toBe(304);
  });

  it('3D and Consoles: the same column of a quarter of the width', () => {
    for (const page of ['3d', 'consoles'] as const) {
      const { api, added } = sizedStub();
      applyLayoutSpec(api, PAGE_LAYOUTS[page], title);
      const column = added.find((options) => options['initialWidth'] !== undefined);
      expect(column?.['initialWidth']).toBe(250);
    }
  });

  it('Patch: a 30% column on the right for the library, even without the new panels', () => {
    const { api, added } = sizedStub();
    applyLayoutSpec(api, PAGE_LAYOUTS.patch, title);
    expect(added.find((options) => options['id'] === 'library')?.['initialWidth']).toBe(300);
    // `fixtureDetails` is skipped by the caller while unregistered; applying the raw spec ignores
    // ids that are not registered instead of failing. Add Fixtures is a popup, not a panel here.
    const ids = added.map((options) => options['id']);
    expect(ids.includes('fixtureDetails')).toBe(getPanel('fixtureDetails') !== undefined);
    expect(ids).not.toContain('patchAdd');
  });

  it('leaves the split to dockview when the workspace has no size yet', () => {
    const { api, added } = sizedStub();
    (api as unknown as { width: number }).width = 0;
    applyLayoutSpec(api, PAGE_LAYOUTS['2d'], title);
    expect(
      added.find((options) => options['id'] === 'programmer')?.['initialWidth'],
    ).toBeUndefined();
  });
});

/** The hook records nothing until it has captured the layout it starts from. */
const settled = () =>
  act(async () => void (await new Promise((resolve) => setTimeout(resolve, 60))));

describe('layout undo per page', () => {
  it('keeps a separate history for each page', async () => {
    const first = await mountDockview();
    const second = await mountDockview();
    const { result } = renderHook(() => ({
      a: useLayoutHistory(first, true, { debounceMs: 5 }),
      b: useLayoutHistory(second, true, { debounceMs: 5 }),
    }));
    await settled();
    first.addPanel({ id: 'clock', component: 'clock', title: 'Clock' });
    second.addPanel({ id: 'patch', component: 'patch', title: 'Patch' });
    await waitFor(() => expect(result.current.a.canUndo).toBe(true));
    await waitFor(() => expect(result.current.b.canUndo).toBe(true));

    // One page's change does not add a step to the other, and undoing one leaves the other alone.
    first.addPanel({ id: 'playback', component: 'playback', title: 'Playback' });
    await waitFor(() => expect(first.panels.length).toBe(2));
    await act(async () => {
      await result.current.a.undo();
    });
    expect(componentsIn(first)).toEqual(['clock']);
    expect(componentsIn(second)).toEqual(['patch']);
    expect(result.current.b.canUndo).toBe(true);
    await act(async () => {
      await result.current.b.undo();
    });
    expect(second.panels.length).toBe(0);
    expect(result.current.a.canRedo).toBe(true);
    expect(result.current.b.canRedo).toBe(true);
  });

  it('a page with no changes of its own has nothing to undo', async () => {
    const first = await mountDockview();
    const second = await mountDockview();
    const { result } = renderHook(() => ({
      a: useLayoutHistory(first, true, { debounceMs: 5 }),
      b: useLayoutHistory(second, true, { debounceMs: 5 }),
    }));
    await settled();
    first.addPanel({ id: 'clock', component: 'clock', title: 'Clock' });
    await waitFor(() => expect(result.current.a.canUndo).toBe(true));
    expect(result.current.b.canUndo).toBe(false);
  });
});
