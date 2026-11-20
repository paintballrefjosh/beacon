import { PERMISSIONS, ROLES } from '@beacon/core';
import type { Role } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import en from '../src/i18n/en.json';
import { actorCan } from '../src/lib/permissions.js';
import { definePanel } from '../src/panels/panel-definition.js';
import { PANELS, availablePanels, getPanel } from '../src/panels/registry.js';
import {
  ROLE_LAYOUTS,
  layoutForRole,
  resolveLayoutSpec,
} from '../src/workspace/default-layouts.js';
import { makeMe } from './helpers.js';

function canFor(role: Role) {
  const { actor } = makeMe(role);
  return (permission: Parameters<typeof actorCan>[1]) => actorCan(actor, permission);
}

function lookupKey(key: string): unknown {
  return key.split('.').reduce<unknown>((node, part) => {
    return typeof node === 'object' && node !== null
      ? (node as Record<string, unknown>)[part]
      : undefined;
  }, en);
}

describe('panel registry', () => {
  it('has unique ids, valid permissions and translated titles', () => {
    const ids = PANELS.map((panel) => panel.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const panel of PANELS) {
      expect(panel.permission === null || PERMISSIONS.includes(panel.permission)).toBe(true);
      expect(typeof lookupKey(panel.titleKey)).toBe('string');
      if (panel.descriptionKey) expect(typeof lookupKey(panel.descriptionKey)).toBe('string');
      expect(getPanel(panel.id)).toBe(panel);
    }
  });

  it('registers the panels of this wave', () => {
    expect(PANELS.map((panel) => panel.id).sort()).toEqual(
      [
        'service',
        'aiReview',
        'channelTest',
        'cueEditor',
        'cueSheet',
        'cuelists',
        'fixtureInspector',
        'groups',
        'playback',
        'presets',
        'programmer',
        'effects',
        'library',
        'outputMonitor',
        'outputSettings',
        'patch',
        'plan2d',
        'profileEditor',
        'shows',
        'visualizer3d',
        'adminUsers',
        'adminRoles',
        'adminTokens',
        'adminSettings',
        'adminAudit',
        'surfaces',
        'rdm',
        'integrations',
        'timecode',
        'propresenter',
      ].sort(),
    );
  });

  it('filters the "Add panel" list by permission', () => {
    const ids = (role: Role) => availablePanels(canFor(role)).map((panel) => panel.id);
    expect(ids('operator')).toEqual([
      'service',
      'visualizer3d',
      'shows',
      'outputMonitor',
      'plan2d',
      'fixtureInspector',
      'patch',
      'cuelists',
      'playback',
      'library',
      'timecode',
    ]);
    expect(ids('programmer')).toEqual([
      'service',
      'visualizer3d',
      'shows',
      'outputMonitor',
      'plan2d',
      'fixtureInspector',
      'patch',
      'groups',
      'presets',
      'cuelists',
      'cueSheet',
      'cueEditor',
      'aiReview',
      'programmer',
      'effects',
      'playback',
      'library',
      'profileEditor',
      'surfaces',
      'timecode',
      'propresenter',
      'integrations',
    ]);
    expect(ids('admin')).toEqual([
      'service',
      'visualizer3d',
      'shows',
      'outputMonitor',
      'outputSettings',
      'channelTest',
      'plan2d',
      'fixtureInspector',
      'patch',
      'groups',
      'presets',
      'cuelists',
      'cueSheet',
      'cueEditor',
      'aiReview',
      'programmer',
      'effects',
      'playback',
      'library',
      'profileEditor',
      'adminUsers',
      'adminRoles',
      'adminTokens',
      'adminSettings',
      'adminAudit',
      'surfaces',
      'timecode',
      'rdm',
      'propresenter',
      'integrations',
    ]);
  });

  it('hides a panel when its permission is revoked from a role', () => {
    const { actor } = makeMe('admin');
    const without = {
      ...actor,
      permissions: actor.permissions.filter((p) => p !== 'output.configure'),
    };
    const ids = availablePanels((permission) => actorCan(without, permission)).map((p) => p.id);
    expect(ids).not.toContain('outputSettings');
    expect(ids).not.toContain('channelTest');
    expect(ids).toContain('shows');
  });

  it('treats a null permission as available to everyone and works with a custom list', () => {
    const open = definePanel({
      id: 'open',
      titleKey: 'panels.shows.title',
      icon: PANELS[0]!.icon,
      component: PANELS[0]!.component,
      permission: null,
    });
    expect(availablePanels(() => false, [open])).toEqual([]);
    expect(availablePanels(canFor('operator'), [open])).toEqual([open]);
  });
});

describe('role default layouts', () => {
  it('only reference registered panels and earlier panels of the same spec', () => {
    for (const role of ROLES) {
      const seen = new Set<string>();
      for (const placement of ROLE_LAYOUTS[role]) {
        expect(getPanel(placement.panel)).toBeDefined();
        if (placement.reference) expect(seen.has(placement.reference)).toBe(true);
        seen.add(placement.panel);
      }
    }
  });

  it('give every role at least one panel it may open', () => {
    for (const role of ROLES) {
      const resolved = resolveLayoutSpec(layoutForRole(role), getPanel, canFor(role));
      expect(resolved.length).toBeGreaterThan(0);
    }
  });

  it('drop panels the user may not open and re-anchor their dependents', () => {
    const resolved = resolveLayoutSpec(layoutForRole('admin'), getPanel, canFor('operator'));
    const ids = resolved.map((placement) => placement.panel);
    expect(ids).not.toContain('outputSettings');
    expect(ids).not.toContain('channelTest');
    // visualizer3d was placed relative to channelTest (dropped): it now follows a kept panel.
    const visualizer = resolved.find((placement) => placement.panel === 'visualizer3d');
    expect(visualizer?.reference).toBeDefined();
    expect(ids).toContain(visualizer?.reference);
  });

  it('skips unknown panel ids', () => {
    const resolved = resolveLayoutSpec(
      [{ panel: 'nope' }, { panel: 'shows' }],
      getPanel,
      () => true,
    );
    expect(resolved.map((p) => p.panel)).toEqual(['shows']);
  });
});
