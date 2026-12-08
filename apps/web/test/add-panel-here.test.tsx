import { render, waitFor } from '@testing-library/react';
import { DockviewReact } from 'dockview-react';
import type { DockviewApi } from 'dockview-react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PanelDefinition } from '../src/panels/panel-definition.js';
import { openPanel } from '../src/workspace/layout-manager.js';
import { buildMovedPanelComponents } from '../src/workspace/panel-host.js';

beforeAll(() => {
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

const COMPONENTS = buildMovedPanelComponents(['a', 'b', 'clock', 'presets']);
const definition = (id: string, singleton = false) =>
  ({ id, titleKey: id, singleton }) as unknown as PanelDefinition;

async function twoGroups(): Promise<DockviewApi> {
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
  const dock = api as unknown as DockviewApi;
  dock.addPanel({ id: 'a', component: 'a', title: 'a' });
  dock.addPanel({ id: 'b', component: 'b', title: 'b', position: { direction: 'right' } });
  return dock;
}

const groupOf = (api: DockviewApi, id: string) => api.getPanel(id)?.group;

describe('Add panel on a group header (right-click)', () => {
  it('adds the new panel as a tab of that group, not the active one', async () => {
    const api = await twoGroups();
    const left = groupOf(api, 'a');
    api.getPanel('b')?.api.setActive();
    if (!left) throw new Error('no left group');
    openPanel(api, definition('clock'), 'Clock', left);
    expect(groupOf(api, 'clock')).toBe(left);
    expect(api.getPanel('clock')?.api.isActive).toBe(true);
  });

  it('moves a panel that may be open only once into that group', async () => {
    const api = await twoGroups();
    openPanel(api, definition('presets', true), 'Presets', groupOf(api, 'b'));
    expect(groupOf(api, 'presets')).toBe(groupOf(api, 'b'));
    openPanel(api, definition('presets', true), 'Presets', groupOf(api, 'a'));
    expect(groupOf(api, 'presets')).toBe(groupOf(api, 'a'));
    expect(api.panels.filter((panel) => panel.api.component === 'presets')).toHaveLength(1);
  });

  it('finds the group from its header, as the right-click does', async () => {
    const api = await twoGroups();
    for (const group of api.groups) {
      const header = group.element.querySelector('.dv-tabs-and-actions-container');
      expect(header).not.toBeNull();
      expect(api.groups.find((candidate) => candidate.element.contains(header))).toBe(group);
    }
  });
});
