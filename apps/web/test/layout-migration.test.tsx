import { render, waitFor } from '@testing-library/react';
import { DockviewReact } from 'dockview-react';
import type { DockviewApi, SerializedDockview } from 'dockview-react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getPanel } from '../src/panels/registry.js';
import { MOVED_PANEL_IDS, getSection, isMovedPanel } from '../src/settings/registry.js';
import { ROLE_LAYOUTS } from '../src/workspace/default-layouts.js';
import {
  LEGACY_CUELIST_PANEL_IDS,
  dropMovedPanels,
  LAYOUT_DEFAULTS_REV,
  migrateCuelistPanels,
  migrateOldDefaults,
  restoreSnapshot,
} from '../src/workspace/layout-manager.js';
import { buildMovedPanelComponents } from '../src/workspace/panel-host.js';
import { ROLES } from '@beacon/core';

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

/** Stand-in components for every id a layout in these tests may name. */
const COMPONENTS = {
  ...buildMovedPanelComponents(MOVED_PANEL_IDS),
  ...buildMovedPanelComponents(['shows', 'patch', 'cuelistTabs', 'service', 'library', 'patchAdd']),
  ...buildMovedPanelComponents(LEGACY_CUELIST_PANEL_IDS),
};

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

const componentsIn = (api: DockviewApi) => api.panels.map((panel) => panel.api.component).sort();

/** A layout as an earlier version saved it: settings screens docked next to working panels. */
async function oldLayout(): Promise<SerializedDockview> {
  const api = await mountDockview();
  api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
  api.addPanel({
    id: 'outputSettings',
    component: 'outputSettings',
    title: 'Output Settings',
    position: { referencePanel: 'shows', direction: 'right' },
  });
  api.addPanel({
    id: 'patch',
    component: 'patch',
    title: 'Patch',
    position: { referencePanel: 'outputSettings', direction: 'below' },
  });
  api.addPanel({
    id: 'adminUsers',
    component: 'adminUsers',
    title: 'Users',
    position: { referencePanel: 'shows', direction: 'within' },
  });
  api.addPanel({
    id: 'adminAudit',
    component: 'adminAudit',
    title: 'Audit log',
    position: { referencePanel: 'patch', direction: 'right' },
  });
  return api.toJSON();
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('layouts saved before the settings screens moved to the Settings window', () => {
  it('lose those panels when loaded, and keep the rest of the arrangement', async () => {
    const saved = await oldLayout();
    document.body.innerHTML = '';
    const api = await mountDockview();
    api.fromJSON(saved);
    expect(componentsIn(api)).toEqual([
      'adminAudit',
      'adminUsers',
      'outputSettings',
      'patch',
      'shows',
    ]);

    expect(dropMovedPanels(api)).toBe(3);
    expect(componentsIn(api)).toEqual(['patch', 'shows']);
    // Groups that held only a moved panel are gone, not left as empty tabs.
    expect(api.groups.every((group) => group.panels.length > 0)).toBe(true);
    expect(api.groups.length).toBe(2);
    // It is a layout dockview can save again.
    expect(JSON.stringify(api.toJSON())).not.toContain('adminUsers');
  });

  it('reports nothing to drop for a layout without moved panels', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
    expect(dropMovedPanels(api)).toBe(0);
    expect(componentsIn(api)).toEqual(['shows']);
  });

  it('also drops a second instance of a moved panel', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
    api.addPanel({ id: 'adminUsers', component: 'adminUsers', title: 'Users' });
    api.addPanel({ id: 'adminUsers-2', component: 'adminUsers', title: 'Users' });
    expect(dropMovedPanels(api)).toBe(2);
    expect(componentsIn(api)).toEqual(['shows']);
  });

  it('can empty a layout entirely, which the workspace answers with the role default', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'outputSettings', component: 'outputSettings', title: 'Output Settings' });
    expect(dropMovedPanels(api)).toBe(1);
    expect(api.panels.length).toBe(0);
  });
});

describe('layouts saved before the Cuelists tab panel replaced the Cue Sheet and Cuelists', () => {
  it('turns the Cue Sheet into the Cuelists tab panel in the same group, keeping its layout', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
    api.addPanel({
      id: 'cueSheet',
      component: 'cueSheet',
      title: 'Cue Sheet',
      params: { layout: 'horizontal' },
      position: { referencePanel: 'shows', direction: 'right' },
    });
    api.addPanel({
      id: 'patch',
      component: 'patch',
      title: 'Patch',
      position: { referencePanel: 'cueSheet', direction: 'within' },
    });
    const saved = api.toJSON();
    document.body.innerHTML = '';
    const loaded = await mountDockview();
    await restoreSnapshot(loaded, { dockview: saved, popouts: [], savedAt: 'now' });

    expect(componentsIn(loaded)).toEqual(['cuelistTabs', 'patch', 'shows']);
    const tabs = loaded.panels.find((panel) => panel.api.component === 'cuelistTabs');
    expect(tabs?.params).toEqual({ layout: 'horizontal' });
    // Same group as the Cue Sheet had (with Patch), not a new split.
    expect(tabs?.group.panels.map((panel) => panel.api.component).sort()).toEqual([
      'cuelistTabs',
      'patch',
    ]);
    expect(loaded.groups.length).toBe(2);
    expect(JSON.stringify(loaded.toJSON())).not.toContain('"cueSheet"');
  });

  it('merges the Cue Sheet and the Cuelists pool into one panel', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'cuelists', component: 'cuelists', title: 'Cuelists' });
    api.addPanel({
      id: 'cueSheet',
      component: 'cueSheet',
      title: 'Cue Sheet',
      position: { referencePanel: 'cuelists', direction: 'right' },
    });
    expect(migrateCuelistPanels(api)).toBe(2);
    expect(componentsIn(api)).toEqual(['cuelistTabs']);
  });

  it('falls back to the Cuelists pool when there is no Cue Sheet', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
    api.addPanel({ id: 'cuelists', component: 'cuelists', title: 'Cuelists' });
    expect(migrateCuelistPanels(api)).toBe(1);
    expect(componentsIn(api)).toEqual(['cuelistTabs', 'shows']);
  });

  it('leaves a layout that already has the new panel, and one without old panels, alone', async () => {
    const api = await mountDockview();
    api.addPanel({ id: 'shows', component: 'shows', title: 'Shows' });
    expect(migrateCuelistPanels(api)).toBe(0);
    api.addPanel({ id: 'cuelistTabs', component: 'cuelistTabs', title: 'Cuelists' });
    api.addPanel({ id: 'cueSheet', component: 'cueSheet', title: 'Cue Sheet' });
    expect(migrateCuelistPanels(api)).toBe(1);
    expect(componentsIn(api)).toEqual(['cuelistTabs', 'shows']);
  });

  it('are gone from the registry and from every default role layout', () => {
    for (const id of LEGACY_CUELIST_PANEL_IDS) expect(getPanel(id)).toBeUndefined();
    expect(getPanel('cuelistTabs')).toBeDefined();
    for (const role of ROLES) {
      for (const placement of ROLE_LAYOUTS[role]) {
        expect(LEGACY_CUELIST_PANEL_IDS).not.toContain(placement.panel);
        expect(LEGACY_CUELIST_PANEL_IDS).not.toContain(placement.reference);
      }
    }
  });
});

describe('the moved panels', () => {
  it('are settings sections, no longer registered panels', () => {
    for (const id of MOVED_PANEL_IDS) {
      expect(getSection(id)).toBeDefined();
      expect(getPanel(id)).toBeUndefined();
      expect(isMovedPanel(id)).toBe(true);
    }
    expect(isMovedPanel('shows')).toBe(false);
  });

  it('are not part of any default role layout', () => {
    for (const role of ROLES) {
      for (const placement of ROLE_LAYOUTS[role]) {
        expect(isMovedPanel(placement.panel)).toBe(false);
        if (placement.reference) expect(isMovedPanel(placement.reference)).toBe(false);
      }
    }
  });
});

describe('the Patch page lost its Add Fixtures tab (defaults revision 2)', () => {
  async function patchPage(
    extra?: (api: DockviewApi) => void,
    active: 'library' | 'patchAdd' = 'library',
  ) {
    const api = await mountDockview();
    api.addPanel({ id: 'patch', component: 'patch', title: 'Patch' });
    api.addPanel({
      id: 'library',
      component: 'library',
      title: 'Library',
      position: { referencePanel: 'patch', direction: 'right' },
    });
    api.addPanel({
      id: 'patchAdd',
      component: 'patchAdd',
      title: 'Add Fixtures',
      position: { referencePanel: 'library', direction: 'within' },
      inactive: active === 'library',
    });
    if (active === 'library') api.getPanel('library')?.api.setActive();
    extra?.(api);
    return api;
  }

  it('closes the Add Fixtures tab that sat behind the Library, so the page matches the new default', async () => {
    const api = await patchPage();
    expect(migrateOldDefaults(api, {})).toBe(true);
    expect(componentsIn(api)).toEqual(['library', 'patch']);
  });

  it('leaves a layout saved under the new revision alone', async () => {
    const api = await patchPage();
    expect(migrateOldDefaults(api, { defaultsRev: LAYOUT_DEFAULTS_REV })).toBe(false);
    expect(componentsIn(api)).toEqual(['library', 'patch', 'patchAdd']);
  });

  it('leaves a panel the user made their own: the tab in front, or one with its own group', async () => {
    const front = await patchPage(undefined, 'patchAdd');
    expect(migrateOldDefaults(front, {})).toBe(false);
    expect(componentsIn(front)).toEqual(['library', 'patch', 'patchAdd']);
  });

  it('leaves it when the group holds other panels too', async () => {
    const api = await patchPage((dock) => {
      dock.addPanel({
        id: 'shows',
        component: 'shows',
        title: 'Shows',
        position: { referencePanel: 'library', direction: 'within' },
        inactive: true,
      });
    });
    expect(migrateOldDefaults(api, {})).toBe(false);
    expect(componentsIn(api)).toContain('patchAdd');
  });

  it('is not part of the default Patch layout, but is still a registered panel', async () => {
    const { PAGE_LAYOUTS } = await import('../src/workspace/default-layouts.js');
    expect(PAGE_LAYOUTS.patch.map((p) => p.panel)).not.toContain('patchAdd');
    expect(getPanel('patchAdd')).toBeDefined();
  });
});
