import type { PanelDefinition } from '../panels/panel-definition.js';
import type { TranslationKey } from '../i18n/index.js';

/**
 * Headings of the "Add panel" menu. The list has 30 entries, so it is split into groups a
 * volunteer can scan. The mapping lives here, not on each panel, so a new panel needs no change
 * to find a home: until it is listed below it shows up under "More".
 */
export const PANEL_GROUPS = {
  run: { labelKey: 'panelGroups.run' },
  program: { labelKey: 'panelGroups.program' },
  rig: { labelKey: 'panelGroups.rig' },
  output: { labelKey: 'panelGroups.output' },
  connect: { labelKey: 'panelGroups.connect' },
  admin: { labelKey: 'panelGroups.admin' },
  more: { labelKey: 'panelGroups.more' },
} as const satisfies Record<string, { labelKey: TranslationKey }>;

export type PanelGroupId = keyof typeof PANEL_GROUPS;

const GROUP_OF: Readonly<Record<string, PanelGroupId>> = {
  service: 'run',
  shows: 'run',
  playback: 'run',
  cuelists: 'run',
  timecode: 'run',
  programmer: 'program',
  cueSheet: 'program',
  cueEditor: 'program',
  presets: 'program',
  groups: 'program',
  effects: 'program',
  aiReview: 'program',
  patch: 'rig',
  library: 'rig',
  profileEditor: 'rig',
  fixtureInspector: 'rig',
  plan2d: 'rig',
  visualizer3d: 'rig',
  rdm: 'rig',
  outputMonitor: 'output',
  outputSettings: 'output',
  channelTest: 'output',
  surfaces: 'connect',
  propresenter: 'connect',
  integrations: 'connect',
  adminUsers: 'admin',
  adminRoles: 'admin',
  adminTokens: 'admin',
  adminSettings: 'admin',
  adminAudit: 'admin',
};

export interface PanelGroup {
  id: PanelGroupId;
  panels: PanelDefinition[];
}

/** The panels sorted into their groups (empty groups left out), keeping registry order. */
export function groupPanels(panels: readonly PanelDefinition[]): PanelGroup[] {
  return (Object.keys(PANEL_GROUPS) as PanelGroupId[])
    .map((id) => ({
      id,
      panels: panels.filter((panel) => (GROUP_OF[panel.id] ?? 'more') === id),
    }))
    .filter((group) => group.panels.length > 0);
}
