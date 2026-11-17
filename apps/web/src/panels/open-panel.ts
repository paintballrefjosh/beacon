import type { DockviewApi } from 'dockview-react';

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
