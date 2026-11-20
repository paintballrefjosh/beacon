import type { Permission } from '@beacon/core';
import { aiReviewPanel } from './ai-review.js';
import { integrationsPanel } from './integrations/integrations-panel.js';
import { proPresenterPanel } from './propresenter.js';
import { adminAuditPanel } from './admin-audit.js';
import { adminRolesPanel } from './admin-roles.js';
import { adminSettingsPanel } from './admin-settings.js';
import { adminTokensPanel } from './admin-tokens.js';
import { adminUsersPanel } from './admin-users.js';
import { channelTestPanel } from './channel-test.js';
import { cueEditorPanel } from './cue-editor.js';
import { cueSheetPanel } from './cue-sheet.js';
import { cuelistsPanel } from './cuelists.js';
import { effectsPanel } from './effects.js';
import { fixtureInspectorPanel } from './fixture-inspector.js';
import { groupsPanel } from './groups.js';
import { libraryPanel } from './library.js';
import { outputMonitorPanel } from './output-monitor.js';
import { outputSettingsPanel } from './output-settings.js';
import { patchPanel } from './patch.js';
import { plan2dPanel } from './plan2d.js';
import { playbackPanel } from './playback.js';
import { presetsPanel } from './presets.js';
import { rdmPanel } from './rdm.js';
import { programmerPanel } from './programmer.js';
import { profileEditorPanel } from './profile-editor.js';
import type { PanelDefinition } from './panel-definition.js';
import { servicePanel } from './service.js';
import { showsPanel } from './shows.js';
import { surfacesPanel } from './surfaces.js';
import { timecodePanel } from './timecode.js';
import { visualizer3dPanel } from './visualizer3d.js';

/**
 * Every panel the workspace knows. To add one: create `src/panels/<name>.tsx` exporting a
 * `definePanel({...})` value, import it above and add it to this list. Nothing else changes:
 * the "Add panel" menu, permission filtering and layout restore all read this list.
 */
export const PANELS: readonly PanelDefinition[] = [
  servicePanel,
  visualizer3dPanel,
  showsPanel,
  outputMonitorPanel,
  outputSettingsPanel,
  channelTestPanel,
  plan2dPanel,
  fixtureInspectorPanel,
  patchPanel,
  groupsPanel,
  presetsPanel,
  cuelistsPanel,
  cueSheetPanel,
  cueEditorPanel,
  aiReviewPanel,
  programmerPanel,
  effectsPanel,
  playbackPanel,
  libraryPanel,
  profileEditorPanel,
  adminUsersPanel,
  adminRolesPanel,
  adminTokensPanel,
  adminSettingsPanel,
  adminAuditPanel,
  surfacesPanel,
  timecodePanel,
  rdmPanel,
  proPresenterPanel,
  integrationsPanel,
];

const BY_ID: ReadonlyMap<string, PanelDefinition> = new Map(
  PANELS.map((panel) => [panel.id, panel]),
);

export function getPanel(id: string): PanelDefinition | undefined {
  return BY_ID.get(id);
}

/** The panels an actor may open, in registry order. */
export function availablePanels(
  can: (permission: Permission | null) => boolean,
  panels: readonly PanelDefinition[] = PANELS,
): PanelDefinition[] {
  return panels.filter((panel) => can(panel.permission));
}
