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
  /**
   * Initial size as a share (0 to 1) of what the new panel splits: the reference panel's group,
   * or the whole workspace when there is no reference. Needs a workspace that is on screen; with
   * no size to measure it is ignored and the split is even.
   */
  ratio?: number;
  /** Add the panel as a tab without making it the active one of its group. */
  inactive?: boolean;
}

/** A default layout as data: panels in the order they are added. */
export type LayoutSpec = readonly PanelPlacement[];

/**
 * Default layouts per role. They are code for now; SPEC §10.1 has Admins publish defaults on
 * the server later, which replaces `layoutForRole`'s source but not its shape.
 *
 * Operator: the Service panel only. Programmer: working views. Admin: working views plus the
 * output tools. Setup and administration screens (output settings, control surfaces, users, ...)
 * are not panels: they open from the menu bar.
 */
export const ROLE_LAYOUTS: Readonly<Record<Role, LayoutSpec>> = {
  // Sunday mode (SPEC §10.3): the Service panel alone, big and calm. Nothing to edit, nothing
  // to get lost in. Operators who are allowed to can still add panels from the top bar.
  operator: [{ panel: 'service' }],
  programmer: [
    { panel: 'shows', size: 520 },
    { panel: 'outputMonitor', reference: 'shows', direction: 'right' },
    { panel: 'visualizer3d', reference: 'shows', direction: 'below', size: 260 },
    { panel: 'cuelistTabs', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'cueEditor', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'aiReview', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'programmer', reference: 'outputMonitor', direction: 'below', size: 420 },
    { panel: 'playback', reference: 'shows', direction: 'within', inactive: true },
  ],
  admin: [
    { panel: 'shows', size: 460 },
    { panel: 'outputMonitor', reference: 'shows', direction: 'right' },
    { panel: 'channelTest', reference: 'shows', direction: 'below', size: 300 },
    { panel: 'visualizer3d', reference: 'channelTest', direction: 'within' },
    { panel: 'cuelistTabs', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'aiReview', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'programmer', reference: 'outputMonitor', direction: 'within', inactive: true },
    { panel: 'playback', reference: 'shows', direction: 'within', inactive: true },
    { panel: 'rdm', reference: 'outputMonitor', direction: 'within', inactive: true },
  ],
};

export function layoutForRole(role: Role | null): LayoutSpec {
  return role ? ROLE_LAYOUTS[role] : ROLE_LAYOUTS.operator;
}

/**
 * The built-in layouts of the pages (SPEC §10.1). The main panel of each page starts with about
 * three quarters of the width. Panels that do not exist (a panel another branch adds later) or
 * that the user may not use are skipped by `resolveLayoutSpec`. The order matters: a column that
 * should run the full height is added before the panel that splits the main area above it.
 */
export const PAGE_LAYOUTS = {
  // The patch table first; the library takes the right column (30%) and the fixture details sit
  // under the table. Adding fixtures is a popup (the Library's Patch fixture button, a double-click
  // on a free address, the Add fixtures buttons); the Add Fixtures panel is still in the Add panel menu.
  patch: [
    { panel: 'patch' },
    { panel: 'library', reference: 'patch', direction: 'right', ratio: 0.3 },
    { panel: 'artnetDevices', reference: 'library', direction: 'within', inactive: true },
    { panel: 'fixtureDetails', reference: 'patch', direction: 'below', ratio: 0.35 },
  ],
  // Vista-style: the opened cuelists as tabs above the 2D plan, the programmer and the masters
  // in a column on the right.
  '2d': [
    { panel: 'plan2d' },
    { panel: 'programmer', reference: 'plan2d', direction: 'right', ratio: 0.25 },
    { panel: 'playback', reference: 'programmer', direction: 'below', ratio: 0.38 },
    { panel: 'cuelistTabs', reference: 'plan2d', direction: 'above', ratio: 0.36 },
  ],
  '3d': [
    { panel: 'visualizer3d' },
    { panel: 'programmer', reference: 'visualizer3d', direction: 'right', ratio: 0.25 },
    { panel: 'playback', reference: 'programmer', direction: 'below', ratio: 0.38 },
    { panel: 'cuelistTabs', reference: 'visualizer3d', direction: 'above', ratio: 0.36 },
  ],
  // The control surfaces manager with the masters its faders and buttons drive beside it.
  consoles: [
    { panel: 'surfaces' },
    { panel: 'playback', reference: 'surfaces', direction: 'right', ratio: 0.25 },
    { panel: 'outputMonitor', reference: 'playback', direction: 'within', inactive: true },
  ],
} as const satisfies Record<'patch' | '2d' | '3d' | 'consoles', LayoutSpec>;

/** The built-in layout of a page for a role (Custom is the role's classic layout). */
export function layoutForPage(page: string, role: Role | null): LayoutSpec {
  if (page === 'custom') return layoutForRole(role);
  return (PAGE_LAYOUTS as Record<string, LayoutSpec>)[page] ?? [];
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
