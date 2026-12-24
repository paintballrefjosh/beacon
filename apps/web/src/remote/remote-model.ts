import { resolveGroupFixtures } from '@beacon/core';
import type { Fixture, Group, Permission, Preset, PresetCategory } from '@beacon/core';
import { UNCATEGORIZED, groupPresets } from '../lib/preset-categories.js';
import type { ProgrammerLayout, WheelControl } from '../lib/programmer-model.js';

// Pure logic of the phone/tablet remote (SPEC §12.2, M8): what a user may do, how the fixture
// picker finds and steps through fixtures, and which controls a selection offers.

export type RemoteAccess =
  /** No `program.edit`: the remote shows "ask an admin". */
  | 'none'
  /** `program.edit`: the remote focuses lights on the output. */
  | 'live';

/** What the focus remote may do for someone holding these permissions. */
export function remoteAccess(can: (permission: Permission) => boolean): RemoteAccess {
  return can('program.edit') ? 'live' : 'none';
}

/** Longest fixture number the keypad accepts. */
export const MAX_FIXTURE_DIGITS = 5;

/** The fixture number typed on the keypad, or `null` for nothing / not a positive integer. */
export function parseFixtureNumber(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export function findByNumber(fixtures: readonly Fixture[], number: number): Fixture | undefined {
  return fixtures.find((fixture) => fixture.number === number);
}

/** Fixtures in number order. */
export function byNumber(fixtures: readonly Fixture[]): Fixture[] {
  return [...fixtures].sort((a, b) => a.number - b.number || a.name.localeCompare(b.name));
}

/**
 * The fixtures Next and Previous step through: the members of the chosen group in the group's
 * own order, or every fixture by number when no group is chosen. Members that no longer exist
 * are skipped.
 */
export function fixturePool(
  fixtures: readonly Fixture[],
  groups: readonly Group[],
  groupId: string | null,
): Fixture[] {
  const group = groupId === null ? undefined : groups.find((g) => g.id === groupId);
  if (!group) return byNumber(fixtures);
  const byId = new Map(fixtures.map((fixture) => [fixture.id as string, fixture]));
  return resolveGroupFixtures(group.id, groups).flatMap((id) => {
    const fixture = byId.get(id);
    return fixture ? [fixture] : [];
  });
}

/**
 * The fixture after (or before) the current selection in the pool, wrapping around. With no
 * selection, more than one fixture selected, or a fixture outside the pool, Next picks the
 * first and Previous the last. `null` for an empty pool.
 */
export function stepFixture(
  pool: readonly Fixture[],
  selection: readonly string[],
  direction: 'next' | 'prev',
): Fixture | null {
  if (pool.length === 0) return null;
  const current = selection.length === 1 ? pool.findIndex((f) => f.id === selection[0]) : -1;
  if (current < 0) return (direction === 'next' ? pool[0] : pool[pool.length - 1]) ?? null;
  const step = direction === 'next' ? 1 : -1;
  return pool[(current + step + pool.length) % pool.length] ?? null;
}

export type SelectionLabel =
  | { kind: 'none' }
  | { kind: 'one'; fixture: Fixture }
  | { kind: 'many'; count: number; group: Group | null };

/** What the big label at the top of the remote says about the selection. */
export function selectionLabel(
  selection: readonly string[],
  fixtures: readonly Fixture[],
  groups: readonly Group[],
): SelectionLabel {
  const byId = new Map(fixtures.map((fixture) => [fixture.id as string, fixture]));
  const known = selection.filter((id) => byId.has(id));
  const first = known.length === 1 ? byId.get(known[0] ?? '') : undefined;
  if (first) return { kind: 'one', fixture: first };
  if (known.length === 0) return { kind: 'none' };
  const group =
    groups.find((g) => {
      const members = resolveGroupFixtures(g.id, groups);
      return members.length === known.length && members.every((id) => known.includes(id));
    }) ?? null;
  return { kind: 'many', count: known.length, group };
}

/** Whether two lists hold the same fixtures, in any order (two empty lists do not count). */
export function sameFixtures(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

export interface PresetTab {
  id: string;
  name: string;
  presets: Preset[];
}

/**
 * The preset categories the remote offers: the ones with presets, in the show's order, then one for
 * presets whose category is gone.
 */
export function presetTabs(
  presets: readonly Preset[],
  categories: readonly PresetCategory[],
  uncategorized: string,
): PresetTab[] {
  const byCategory = groupPresets(presets);
  const known = new Set<string>(categories.map((c) => c.id));
  const orphans = presets.filter((p) => !known.has(p.category)).sort((a, b) => a.number - b.number);
  return [
    ...categories.map((c) => ({ id: c.id, name: c.name, presets: byCategory.get(c.id) ?? [] })),
    { id: UNCATEGORIZED, name: uncategorized, presets: orphans },
  ].filter((tab) => tab.presets.length > 0);
}

/** The id of the Favorites tab; no category can have it. */
export const FAVORITES_TAB = '*favorites*';

/** The favorites this show has, in the order they were added. */
export function favoritesOf(presets: readonly Preset[], favorites: readonly string[]): Preset[] {
  const byId = new Map(presets.map((preset) => [preset.id as string, preset]));
  return favorites.flatMap((id) => byId.get(id) ?? []);
}

/** The controls a selection offers on the remote. */
export interface RemoteControls {
  intensity: boolean;
  color: boolean;
  /** Pan and tilt (hidden for fixtures that cannot move). */
  position: boolean;
  zoom: string | null;
  focus: string | null;
  /** The slots of the first color wheel, for movers without RGB. */
  wheel: WheelControl | null;
}

export function remoteControls(layout: ProgrammerLayout): RemoteControls {
  const color = layout.color;
  const attributes = new Set(layout.beam.map((control) => control.attribute));
  const focusAttribute = ['Focus1', 'Focus2', 'Focus3'].find((name) => attributes.has(name));
  return {
    intensity: layout.intensity !== null,
    color: color !== null && (color.rgb || color.cmy || color.white),
    position:
      layout.position !== null &&
      (layout.position.pan.length > 0 || layout.position.tilt.length > 0),
    zoom: attributes.has('Zoom') ? 'Zoom' : null,
    focus: focusAttribute ?? null,
    wheel: color?.wheels[0] ?? null,
  };
}

/** How long Flash keeps the fixture highlighted. */
export const FLASH_MS = 1500;

/** The remote lives at this path (the server's single-page fallback serves it). */
export const REMOTE_PATH = '/remote';

export function isRemotePath(pathname: string): boolean {
  return pathname === REMOTE_PATH || pathname.startsWith(`${REMOTE_PATH}/`);
}
