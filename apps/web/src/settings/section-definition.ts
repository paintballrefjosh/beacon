import type { Permission } from '@beacon/core';
import type { ComponentType } from 'react';
import type { TranslationKey } from '../i18n/index.js';
import type { IconComponent } from '../ui/icons.js';

/** The two groups of the Settings window's sidebar (and of the Setup / Admin menus). */
export type SettingsGroupId = 'setup' | 'admin';

/**
 * One screen of the Settings window. These screens used to be dockable panels; they are rarely
 * needed and never alongside other panels, so they open in a window from the Setup and Admin
 * menus instead. A section reuses its old panel's component unchanged, and keeps the panel's id
 * so a saved layout that still names it can be recognised (see `moved-panels.ts`).
 */
export interface SettingsSection {
  /** Stable id, `camelCase`. It is also the id the screen had as a panel. Never rename one. */
  id: string;
  group: SettingsGroupId;
  /** i18n key of the menu entry and sidebar label. */
  titleKey: TranslationKey;
  /** i18n key of a one-line description (the menu tooltip and the sidebar hint). */
  descriptionKey?: TranslationKey;
  icon: IconComponent;
  /** The screen body. It fills the window's content area and takes no props. */
  component: ComponentType;
  /** Permission needed to open it (`null` = any signed-in user); the server enforces the real one. */
  permission: Permission | null;
}

export function defineSection(section: SettingsSection): SettingsSection {
  return section;
}
