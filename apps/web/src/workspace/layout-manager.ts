import type { DockviewApi } from 'dockview-react';
import { getPanel } from '../panels/registry.js';
import { isMovedPanel } from '../settings/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import type { PanelPlacement } from './default-layouts.js';
import type { LayoutSnapshot } from './layout-store.js';
import { applyPlacements, capturePlacements, getScreens } from './popout-placement.js';

/** The dockview panel id for a new instance of a registry panel. */
export function nextPanelId(api: DockviewApi, definition: PanelDefinition): string {
  const taken = new Set(api.panels.map((panel) => panel.id));
  if (!taken.has(definition.id)) return definition.id;
  let n = 2;
  while (taken.has(`${definition.id}-${n}`)) n++;
  return `${definition.id}-${n}`;
}

/**
 * Open a panel. A singleton that is already open is brought to the front instead (also when it
 * lives in a pop-out window). New panels join the active group as a tab.
 */
export function openPanel(api: DockviewApi, definition: PanelDefinition, title: string): void {
  if (definition.singleton) {
    const existing = api.panels.find((panel) => panel.api.component === definition.id);
    if (existing) {
      existing.api.setActive();
      return;
    }
  }
  const active = api.activeGroup;
  api.addPanel({
    id: nextPanelId(api, definition),
    component: definition.id,
    title,
    ...(active ? { position: { referenceGroup: active, direction: 'within' as const } } : {}),
  });
}

/** Replace the workspace with a default layout. `titles` maps panel ids to their translation. */
export function applyLayoutSpec(
  api: DockviewApi,
  placements: readonly PanelPlacement[],
  titles: (definition: PanelDefinition) => string,
): void {
  api.clear();
  for (const placement of placements) {
    const definition = getPanel(placement.panel);
    if (!definition) continue;
    const horizontal = placement.direction === 'left' || placement.direction === 'right';
    api.addPanel({
      id: nextPanelId(api, definition),
      component: definition.id,
      title: titles(definition),
      ...(placement.reference && api.getPanel(placement.reference)
        ? {
            position: {
              referencePanel: placement.reference,
              direction: placement.direction ?? 'within',
            },
          }
        : {}),
      ...(placement.inactive ? { inactive: true } : {}),
      ...(placement.size
        ? horizontal
          ? { initialWidth: placement.size }
          : { initialHeight: placement.size }
        : {}),
    });
  }
}

/**
 * Close panels that moved to the Settings window (Output Settings, Users, ...). A layout saved
 * before the move still names them. They are closed rather than replaced by a placeholder: a
 * panel that only says "this moved" is clutter in a layout, and dockview removes the group of a
 * closed last panel by itself, so the rest of the arrangement stays as the user left it. Returns
 * how many were closed, so the caller can tell the user once.
 */
export function dropMovedPanels(api: DockviewApi): number {
  let dropped = 0;
  for (const panel of [...api.panels]) {
    if (isMovedPanel(panel.api.component)) {
      panel.api.close();
      dropped++;
    }
  }
  return dropped;
}

/**
 * Panel ids that were replaced by the Cuelists tab panel. A layout saved before that still names
 * them: the Cue Sheet (one cuelist at a time, picked from a dropdown) and the Cuelists pool.
 */
export const LEGACY_CUELIST_PANEL_IDS: readonly string[] = ['cueSheet', 'cuelists'];

/** The panel that replaced them (`panels/cuelist-tabs.tsx`). */
export const CUELIST_TABS_PANEL_ID = 'cuelistTabs';

/**
 * Replace the old Cue Sheet and Cuelists panels of a loaded layout with the one Cuelists tab
 * panel. It takes the place of the Cue Sheet (else the Cuelists pool) in the same group, keeps the
 * Cue Sheet's Vertical / Horizontal choice, and becomes the group's active tab when an old panel
 * was. Several old panels give one new panel (it is a singleton). Returns how many were replaced.
 */
export function migrateCuelistPanels(api: DockviewApi): number {
  const legacy = api.panels.filter((panel) =>
    LEGACY_CUELIST_PANEL_IDS.includes(panel.api.component),
  );
  if (legacy.length === 0) return 0;
  const present = api.panels.some((panel) => panel.api.component === CUELIST_TABS_PANEL_ID);
  const primary = legacy.find((panel) => panel.api.component === 'cueSheet') ?? legacy[0];
  if (!present && primary) {
    const layout: unknown = primary.params?.['layout'];
    api.addPanel({
      id: CUELIST_TABS_PANEL_ID,
      component: CUELIST_TABS_PANEL_ID,
      title: 'Cuelists',
      ...(layout === 'vertical' || layout === 'horizontal' ? { params: { layout } } : {}),
      position: { referencePanel: primary.id, direction: 'within' },
      ...(legacy.some((panel) => panel.api.isActive) ? {} : { inactive: true }),
    });
  }
  for (const panel of legacy) panel.api.close();
  return legacy.length;
}

/** Close panels the user may not use (permission revoked, panel removed from the registry). */
export function closeForbiddenPanels(
  api: DockviewApi,
  can: (permission: PanelDefinition['permission']) => boolean,
): number {
  let closed = 0;
  for (const panel of [...api.panels]) {
    const definition = getPanel(panel.api.component);
    if (!definition || !can(definition.permission)) {
      panel.api.close();
      closed++;
    }
  }
  return closed;
}

export async function captureSnapshot(api: DockviewApi): Promise<LayoutSnapshot> {
  const screens = await getScreens(false);
  return {
    dockview: api.toJSON(),
    popouts: capturePlacements(api.getPopouts(), screens),
    savedAt: new Date().toISOString(),
  };
}

/**
 * Load a snapshot into the workspace and put pop-out windows back on their screens. Throws if
 * dockview cannot read it (the caller falls back to the role default).
 */
export async function restoreSnapshot(api: DockviewApi, snapshot: LayoutSnapshot): Promise<void> {
  api.fromJSON(snapshot.dockview);
  migrateCuelistPanels(api);
  if (snapshot.popouts.length > 0) {
    await api.popoutRestorationPromise;
    const screens = await getScreens(false);
    applyPlacements(api.getPopouts(), snapshot.popouts, screens);
  }
}
