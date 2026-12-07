import type { Permission } from '@beacon/core';
import type { IDockviewPanelProps } from 'dockview-react';
import type { ComponentType, ReactNode } from 'react';
import type { TranslationKey } from '../i18n/index.js';
import type { IconComponent } from '../ui/icons.js';

/** What dockview passes to a panel component (`api`, `containerApi`, `params`). */
export type PanelProps = IDockviewPanelProps;

/**
 * One panel type the workspace can show. Add a panel by creating a file in `src/panels/` that
 * exports a `definePanel({...})` value and adding it to `PANELS` in `registry.ts`.
 */
export interface PanelDefinition {
  /**
   * Stable id, `camelCase`. It is the dockview component name saved in layouts, so never
   * rename one (add a new id and keep a migration instead).
   */
  id: string;
  /** i18n key (in `src/i18n/en.json`) of the tab title and "Add panel" menu entry. */
  titleKey: TranslationKey;
  /** i18n key of a one-line description shown in the "Add panel" menu. */
  descriptionKey?: TranslationKey;
  icon: IconComponent;
  /** The panel body. It renders inside a PanelFrame (error boundary, theme, dialog portal). */
  component: ComponentType<PanelProps>;
  /**
   * Permission needed to open the panel (`null` = any signed-in user). The server enforces
   * the real permission on every call; this only hides what a user cannot use.
   */
  permission: Permission | null;
  /** At most one instance per workspace: "Add panel" focuses the existing one. */
  singleton?: boolean;
  /**
   * The panel names its own tab (`api.setTitle`, e.g. the selected cuelist). Until it does, the
   * tab shows `titleKey`.
   */
  dynamicTitle?: boolean;
  /** Rendered after the title in the panel's tab (a pending count); renders nothing for "none". */
  tabBadge?: ComponentType;
  /**
   * Wraps the title in the panel's tab: draws the animated underline (`SetMark`) when something
   * in the panel is set on the selected fixtures.
   */
  tabMark?: ComponentType<{ children: ReactNode }>;
}

export function definePanel(definition: PanelDefinition): PanelDefinition {
  return definition;
}
