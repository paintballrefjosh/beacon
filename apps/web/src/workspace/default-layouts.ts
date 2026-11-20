import type { Role } from '@beacon/core';
import type { PanelDefinition } from '../panels/panel-definition.js';

/** Where a panel goes relative to one added before it. */
export type Direction = 'left' | 'right' | 'above' | 'below' | 'within';

export interface PanelPlacement {
  /** Registry id of the panel. */
  panel: string;
  /** Another panel of the same spec to place this one next to (default: the whole workspace). */
  reference?: string;
  direction?: Direction;
  /** Initial size in pixels along the split. */
  size?: number;
  /** Add the panel as a tab without making it the active one of its group. */
  inactive?: boolean;
}

/** A default layout as data: panels in the order they are added. */
export type LayoutSpec = readonly PanelPlacement[];

/**
 * Default layouts per role. They are code for now; SPEC §10.1 has Admins publish defaults on
 * the server later, which replaces `layoutForRole`'s source but not its shape.
 *
 * Operator: the Service panel only. Programmer: working views. Admin: everything for setup.
 */
export const ROLE_LAYOUTS: Readonly<Record<Role, LayoutSpec>> = {
  // Sunday mode (SPEC §10.3): the Service panel alone, big and calm. Nothing to edit, nothing
  // to get lost in. Operators who are allowed to can still add panels from the top bar.
  operator: [{ panel: 'service' }],
  programmer: [
    { panel: 'shows', size: 520 },
    { panel: 'outputMonitor', reference: 'shows', direction: 'right' },
    { panel: 'visualizer3d', reference: 'shows', direction: 'below', size: 260 },
    { panel: 'cuelists', reference: 'shows', direction: 'within', inactive: true },
    { panel: 'cueSheet', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'cueEditor', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'aiReview', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'programmer', reference: 'outputMonitor', direction: 'below', size: 420 },
    { panel: 'playback', reference: 'cuelists', direction: 'within', inactive: true },
  ],
  admin: [
    { panel: 'shows', size: 460 },
    { panel: 'outputMonitor', reference: 'shows', direction: 'right' },
    { panel: 'outputSettings', reference: 'outputMonitor', direction: 'within' },
    { panel: 'channelTest', reference: 'shows', direction: 'below', size: 300 },
    { panel: 'visualizer3d', reference: 'channelTest', direction: 'within' },
    { panel: 'cuelists', reference: 'shows', direction: 'within', inactive: true },
    { panel: 'cueSheet', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'aiReview', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'programmer', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'playback', reference: 'cuelists', direction: 'within', inactive: true },
    { panel: 'surfaces', reference: 'outputSettings', direction: 'within', inactive: true },
    { panel: 'rdm', reference: 'outputSettings', direction: 'within', inactive: true },
  ],
};

export function layoutForRole(role: Role | null): LayoutSpec {
  return role ? ROLE_LAYOUTS[role] : ROLE_LAYOUTS.operator;
}

/**
 * Drop placements the user cannot use (unknown panel, missing permission). A placement that
 * pointed at a dropped panel falls back to the previous kept panel, so the layout stays
 * connected instead of splitting off from nothing.
 */
export function resolveLayoutSpec(
  spec: LayoutSpec,
  lookup: (id: string) => PanelDefinition | undefined,
  can: (permission: PanelDefinition['permission']) => boolean,
): PanelPlacement[] {
  const kept: PanelPlacement[] = [];
  for (const placement of spec) {
    const panel = lookup(placement.panel);
    if (!panel || !can(panel.permission)) continue;
    const referenceKept = placement.reference
      ? kept.some((candidate) => candidate.panel === placement.reference)
      : false;
    if (placement.reference && !referenceKept) {
      const fallback = kept.at(-1);
      kept.push({
        panel: placement.panel,
        ...(fallback ? { reference: fallback.panel, direction: 'within' as const } : {}),
        ...(placement.inactive ? { inactive: true } : {}),
      });
    } else {
      kept.push(placement);
    }
  }
  return kept;
}
