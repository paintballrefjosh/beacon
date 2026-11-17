import type { Fixture, FixtureProfile } from '@beacon/core';
import { spanOverflows } from '@beacon/core';
import type { PatchConflict } from '../api/rig.js';

/** One line of the Patch table. */
export interface PatchRow {
  id: string;
  number: number;
  name: string;
  profileId: string;
  /** "Manufacturer Model", or a placeholder when the profile is missing. */
  profileLabel: string;
  modeId: string;
  modeName: string;
  /** Channels the fixture occupies (0 when its profile or mode is unknown). */
  footprint: number;
  universe: number | null;
  address: number | null;
  endAddress: number | null;
  tags: string[];
  /** The fixtures this one overlaps with. */
  conflictsWith: { id: string; number: number; name: string }[];
  /** Runs past address 512. */
  overflow: boolean;
}

export interface PatchRows {
  patched: PatchRow[];
  unpatched: PatchRow[];
}

/** `1.001`: universe, then the start address padded to three digits. */
export function formatAddress(universe: number, address: number): string {
  return `${universe}.${String(address).padStart(3, '0')}`;
}

/** Build the table rows, each group sorted by fixture number. */
export function buildRows(
  fixtures: readonly Fixture[],
  profiles: readonly FixtureProfile[],
  conflicts: readonly PatchConflict[],
): PatchRows {
  const profileById = new Map(profiles.map((p) => [p.id as string, p]));
  const overlaps = new Map<string, Map<string, { id: string; number: number; name: string }>>();
  for (const conflict of conflicts) {
    const [a, b] = conflict.fixtures;
    for (const [self, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const list =
        overlaps.get(self.id) ?? new Map<string, { id: string; number: number; name: string }>();
      list.set(other.id, other);
      overlaps.set(self.id, list);
    }
  }
  const rows = fixtures.map((fixture): PatchRow => {
    const profile = profileById.get(fixture.profileId);
    const mode = profile?.modes.find((m) => m.id === fixture.modeId);
    const footprint = mode?.footprint ?? 0;
    const patch = fixture.patch;
    return {
      id: fixture.id,
      number: fixture.number,
      name: fixture.name,
      profileId: fixture.profileId,
      profileLabel: profile ? `${profile.manufacturer} ${profile.model}` : '',
      modeId: fixture.modeId,
      modeName: mode?.name ?? '',
      footprint,
      universe: patch?.universe ?? null,
      address: patch?.address ?? null,
      endAddress: patch && footprint > 0 ? patch.address + footprint - 1 : null,
      tags: fixture.tags ?? [],
      conflictsWith: [...(overlaps.get(fixture.id)?.values() ?? [])],
      overflow:
        patch && footprint > 0 ? spanOverflows({ address: patch.address, footprint }) : false,
    };
  });
  const byNumber = (a: PatchRow, b: PatchRow) =>
    a.number - b.number || a.name.localeCompare(b.name);
  return {
    patched: rows.filter((r) => r.universe !== null).sort(byNumber),
    unpatched: rows.filter((r) => r.universe === null).sort(byNumber),
  };
}

export type AddressInput =
  | { kind: 'unpatch' }
  | { kind: 'patch'; universe: number; address: number }
  | { kind: 'error'; reason: 'format' | 'universe' | 'address' };

/**
 * Parse what a user types into the address cell: `2.045`, `2/45`, `2:45` (universe and
 * address), `45` (address in the current universe) or nothing (unpatch).
 */
export function parseAddressInput(text: string, currentUniverse: number | null): AddressInput {
  const value = text.trim();
  if (value === '') return { kind: 'unpatch' };
  const full = /^(\d{1,5})\s*[./:]\s*(\d{1,3})$/.exec(value);
  const short = /^(\d{1,3})$/.exec(value);
  let universe: number;
  let address: number;
  if (full?.[1] && full[2]) {
    universe = Number(full[1]);
    address = Number(full[2]);
  } else if (short?.[1]) {
    universe = currentUniverse ?? 1;
    address = Number(short[1]);
  } else {
    return { kind: 'error', reason: 'format' };
  }
  if (universe < 1 || universe > 63999) return { kind: 'error', reason: 'universe' };
  if (address < 1 || address > 512) return { kind: 'error', reason: 'address' };
  return { kind: 'patch', universe, address };
}

export interface ClickModifiers {
  shift: boolean;
  /** Ctrl on Windows/Linux, Cmd on macOS. */
  toggle: boolean;
}

/**
 * The selection after a click on `id`, in the usual spreadsheet way: plain click selects only
 * that row, Ctrl/Cmd toggles it, Shift selects the range from the anchor (the last plain or
 * toggled click) to it.
 */
export function selectionAfterClick(
  current: readonly string[],
  orderedIds: readonly string[],
  id: string,
  modifiers: ClickModifiers,
  anchor: string | null,
): { selection: string[]; anchor: string } {
  if (modifiers.shift && anchor !== null) {
    const from = orderedIds.indexOf(anchor);
    const to = orderedIds.indexOf(id);
    if (from >= 0 && to >= 0) {
      const [lo, hi] = from < to ? [from, to] : [to, from];
      const range = orderedIds.slice(lo, hi + 1);
      // Keep what was already selected when Ctrl is also held; otherwise the range replaces it.
      const base = modifiers.toggle ? current.filter((x) => !range.includes(x)) : [];
      return { selection: [...base, ...range], anchor };
    }
  }
  if (modifiers.toggle) {
    const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id];
    return { selection: next, anchor: id };
  }
  return { selection: [id], anchor: id };
}

/** Move the selection one row (arrow keys); Shift extends from the anchor. */
export function selectionAfterArrow(
  current: readonly string[],
  orderedIds: readonly string[],
  delta: -1 | 1,
  extend: boolean,
  anchor: string | null,
): { selection: string[]; anchor: string | null; focus: string | null } {
  if (orderedIds.length === 0) return { selection: [], anchor, focus: null };
  const last = current[current.length - 1];
  const at = last === undefined ? -1 : orderedIds.indexOf(last);
  const target = Math.min(
    orderedIds.length - 1,
    Math.max(0, at < 0 ? (delta > 0 ? 0 : orderedIds.length - 1) : at + delta),
  );
  const targetId = orderedIds[target] as string;
  if (!extend) return { selection: [targetId], anchor: targetId, focus: targetId };
  const anchorId = anchor ?? last ?? targetId;
  const a = orderedIds.indexOf(anchorId);
  const [lo, hi] = a < target ? [a, target] : [target, a];
  return { selection: orderedIds.slice(lo, hi + 1), anchor: anchorId, focus: targetId };
}
