import type { DockviewApi, DockviewGroupPanel } from 'dockview-react';
import { getPanel } from '../panels/registry.js';
import { isMovedPanel } from '../settings/registry.js';
import type { PanelDefinition } from '../panels/panel-definition.js';
import type { PanelPlacement } from './default-layouts.js';
import { snapshotPage } from './layout-store.js';
import type { LayoutSnapshot } from './layout-store.js';
import type { PageId } from './pages.js';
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
 * lives in a pop-out window). New panels join the active group as a tab, or `into` when given (a
 * right-click on that group's header: Add panel); a singleton open elsewhere moves there.
 */
export function openPanel(
  api: DockviewApi,
  definition: PanelDefinition,
  title: string,
  into?: DockviewGroupPanel,
): void {
  if (definition.singleton) {
    const existing = api.panels.find((panel) => panel.api.component === definition.id);
    if (existing) {
      if (into && existing.group !== into) existing.api.moveTo({ group: into, position: 'center' });
      existing.api.setActive();
      return;
    }
  }
  if (into && !into.header.hidden) {
    api.addPanel({
      id: nextPanelId(api, definition),
      component: definition.id,
      title,
      position: { referenceGroup: into, direction: 'within' },
    });
    return;
  }
  // Never add into the header-less Cuelists group of the 2D/3D pages: the new panel would cover
  // the cuelists with no tab to switch back. Use another group on the page instead.
  const active =
    api.activeGroup && !api.activeGroup.header.hidden
      ? api.activeGroup
      : api.groups.find((group) => !group.header.hidden && group.api.location.type === 'grid');
  api.addPanel({
    id: nextPanelId(api, definition),
    component: definition.id,
    title,
    ...(active ? { position: { referenceGroup: active, direction: 'within' as const } } : {}),
  });
}

/**
 * The size in pixels a placement asks for: its `size`, else its `ratio` of the reference group (or
 * of the whole workspace) along the split. `undefined` when nothing can be measured yet (the
 * workspace is not on screen), which leaves the split to dockview's even default.
 */
function placementSize(api: DockviewApi, placement: PanelPlacement): number | undefined {
  if (placement.size) return placement.size;
  if (!placement.ratio) return undefined;
  const horizontal = placement.direction === 'left' || placement.direction === 'right';
  const reference = placement.reference ? api.getPanel(placement.reference) : undefined;
  const whole = reference ? reference.group.api : api;
  const extent = horizontal ? whole.width : whole.height;
  return extent > 0 ? Math.round(extent * placement.ratio) : undefined;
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
    const size = placementSize(api, placement);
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
      ...(size ? (horizontal ? { initialWidth: size } : { initialHeight: size }) : {}),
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

/**
 * Revision of the built-in page layouts. 2: the Patch page no longer starts with the Add Fixtures
 * panel as a tab beside the Library (adding fixtures is a popup now).
 */
export const LAYOUT_DEFAULTS_REV = 2;

/**
 * Bring a Patch page saved under revision 1 to the current default: the Add Fixtures panel that
 * sat as a background tab in the Library's group is closed, so a user who never arranged that page
 * gets the new default. A panel the user made their own (its own group, or the tab in front, or
 * a group of more panels) is left alone, and it stays in the Add panel menu for anyone who wants
 * it. Returns whether it closed the panel.
 */
export function migrateOldDefaults(
  api: DockviewApi,
  snapshot: Pick<LayoutSnapshot, 'defaultsRev'>,
): boolean {
  if ((snapshot.defaultsRev ?? 1) >= LAYOUT_DEFAULTS_REV) return false;
  const add = api.panels.find((panel) => panel.api.component === 'patchAdd');
  if (!add) return false;
  const group = add.api.group;
  const panels = group.panels.map((panel) => panel.api.component);
  const onlyWithLibrary = panels.length === 2 && panels.includes('library');
  if (!onlyWithLibrary || add.api.isActive) return false;
  add.api.close();
  return true;
}

/** The layout on screen. `page` tags it for named layouts, which are offered on one page only. */
export async function captureSnapshot(api: DockviewApi, page?: PageId): Promise<LayoutSnapshot> {
  lastScreens = await getScreens(false);
  return captureSnapshotNow(api, page);
}

/** The screens as they were at the last capture. */
let lastScreens: Awaited<ReturnType<typeof getScreens>> = null;

/** {@link captureSnapshot} without waiting, for when the page is about to go away. */
export function captureSnapshotNow(api: DockviewApi, page?: PageId): LayoutSnapshot {
  return {
    dockview: api.toJSON(),
    popouts: capturePlacements(api.getPopouts(), lastScreens),
    savedAt: new Date().toISOString(),
    defaultsRev: LAYOUT_DEFAULTS_REV,
    ...(page ? { page } : {}),
  };
}

/**
 * A page's main panel cannot be closed (SPEC §10.1): the tab has no close button, and this puts
 * the panel back when it is missing anyway, whether a stored layout never had it, an old layout
 * was restored, or something closed it by code. It joins the active group as a tab (the layout
 * the user arranged is otherwise left as it is). A user who may not use the panel is left
 * alone: the page is hidden for them. Returns whether it had to be added.
 */
export function ensureMainPanel(
  api: DockviewApi,
  mainPanel: string | null,
  title: (definition: PanelDefinition) => string,
  can: (permission: PanelDefinition['permission']) => boolean,
): boolean {
  if (!mainPanel) return false;
  const definition = getPanel(mainPanel);
  if (!definition || !can(definition.permission)) return false;
  if (api.panels.some((panel) => panel.api.component === mainPanel)) return false;
  const reference = api.activeGroup ?? api.groups[0];
  api.addPanel({
    id: nextPanelId(api, definition),
    component: definition.id,
    title: title(definition),
    ...(reference ? { position: { referenceGroup: reference, direction: 'within' as const } } : {}),
  });
  return true;
}

/**
 * Draw the Cuelists panel's group without the dockview tab header while that panel is alone in
 * it (the 2D and 3D pages): the panel's own LIVE and cuelist tabs are then the top-level tabs of
 * the area. The header comes back as soon as another panel joins the group, so the user can
 * switch tabs, and goes again when it leaves. `enabled` false shows every header (other pages).
 * The flag is saved with the layout (`hideHeader`), and this is run after every load and change
 * so the rule, not the saved flag, decides. Returns how many headers changed.
 */
export function syncBareCuelists(api: DockviewApi, enabled: boolean): number {
  let changed = 0;
  for (const group of api.groups) {
    const bare =
      enabled &&
      group.panels.length === 1 &&
      group.panels[0]?.api.component === CUELIST_TABS_PANEL_ID &&
      group.api.location.type === 'grid';
    if (group.header.hidden !== bare) {
      group.header.hidden = bare;
      changed++;
    }
  }
  return changed;
}

/**
 * Load a snapshot into the workspace and put pop-out windows back on their screens. Throws if
 * dockview cannot read it (the caller falls back to the role default).
 */
export async function restoreSnapshot(api: DockviewApi, snapshot: LayoutSnapshot): Promise<void> {
  api.fromJSON(snapshot.dockview);
  migrateCuelistPanels(api);
  if (snapshotPage(snapshot) === 'patch') migrateOldDefaults(api, snapshot);
  if (snapshot.popouts.length > 0) {
    await api.popoutRestorationPromise;
    const screens = await getScreens(false);
    applyPlacements(api.getPopouts(), snapshot.popouts, screens);
  }
}
