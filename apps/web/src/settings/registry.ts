import type { Permission } from '@beacon/core';
import { adminAuditSection } from '../panels/admin-audit.js';
import { adminLimitsSection } from '../panels/admin-limits.js';
import { adminRolesSection } from '../panels/admin-roles.js';
import { adminSettingsSection } from '../panels/admin-settings.js';
import { adminTokensSection } from '../panels/admin-tokens.js';
import { adminUsersSection } from '../panels/admin-users.js';
import { backupsSection } from '../panels/backups.js';
import { integrationsSection } from '../panels/integrations/integrations-panel.js';
import { outputSettingsSection } from '../panels/output-settings.js';
import { networkMidiSection } from '../panels/network-midi.js';
import { proPresenterSection } from '../panels/propresenter.js';
import type { SettingsGroupId, SettingsSection } from './section-definition.js';

/**
 * Every screen of the Settings window, in menu and sidebar order. To add one: create the
 * component, export a `defineSection({...})` value, import it above and list it here. The menus,
 * the sidebar and permission filtering all read this list.
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  outputSettingsSection,
  proPresenterSection,
  networkMidiSection,
  integrationsSection,
  adminSettingsSection,
  backupsSection,
  adminUsersSection,
  adminRolesSection,
  adminTokensSection,
  adminLimitsSection,
  adminAuditSection,
];

const BY_ID: ReadonlyMap<string, SettingsSection> = new Map(
  SETTINGS_SECTIONS.map((section) => [section.id, section]),
);

export function getSection(id: string): SettingsSection | undefined {
  return BY_ID.get(id);
}

/** The sections an actor may open, in registry order. */
export function availableSections(
  can: (permission: Permission | null) => boolean,
  sections: readonly SettingsSection[] = SETTINGS_SECTIONS,
): SettingsSection[] {
  return sections.filter((section) => can(section.permission));
}

export interface SectionGroup {
  id: SettingsGroupId;
  sections: SettingsSection[];
}

/** Sections sorted into their groups (empty groups left out), keeping registry order. */
export function groupSections(sections: readonly SettingsSection[]): SectionGroup[] {
  return (['setup', 'admin'] as const)
    .map((id) => ({ id, sections: sections.filter((section) => section.group === id) }))
    .filter((group) => group.sections.length > 0);
}

/**
 * Ids these screens had when they were dockable panels. A layout saved before the move may still
 * hold one: the workspace drops such a panel on load (see `layout-manager.closeForbiddenPanels`).
 */
export const MOVED_PANEL_IDS: readonly string[] = SETTINGS_SECTIONS.map((section) => section.id);

export function isMovedPanel(componentId: string): boolean {
  return BY_ID.has(componentId);
}
