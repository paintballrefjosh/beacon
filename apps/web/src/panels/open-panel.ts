import type { DockviewApi } from 'dockview-react';
import { createContext, useContext } from 'react';

/**
 * Focus an already-open panel of this type, or add it next to the active one. A tiny sibling of
 * `workspace/layout-manager.openPanel` that does not need the panel registry, so a panel can open
 * another panel without an import cycle.
 */
export function focusOrOpenPanel(api: DockviewApi, componentId: string, title: string): void {
  const existing = api.panels.find((panel) => panel.api.component === componentId);
  if (existing) {
    existing.api.setActive();
    return;
  }
  const active = api.activeGroup;
  api.addPanel({
    id: componentId,
    component: componentId,
    title,
    ...(active ? { position: { referenceGroup: active, direction: 'within' as const } } : {}),
  });
}

const NOOP_OPENER = (): void => undefined;

/**
 * Opens (or focuses) a panel by its registry id from anywhere under the workspace: a toast
 * action, the top bar, a banner in another panel. `null` outside a workspace (tests), where
 * there is nothing to open.
 */
export const PanelOpenerContext = createContext<((panelId: string) => void) | null>(null);

/** The workspace's "open this panel" function; a no-op when there is no workspace. */
export function useOpenPanel(): (panelId: string) => void {
  return useContext(PanelOpenerContext) ?? NOOP_OPENER;
}
