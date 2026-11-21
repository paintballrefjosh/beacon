import { formatAddress } from './patch-rows.js';
import type { PatchRow } from './patch-rows.js';

/** Addresses in a DMX universe. */
export const UNIVERSE_SIZE = 512;

/** One fixture's footprint on a universe, for the Patch panel's universe map. */
export interface UniverseBlock {
  row: PatchRow;
  /** First address (1-based). */
  start: number;
  /** Last address, cut off at 512 when the fixture runs past the end. */
  end: number;
  /** The fixture needs more than the universe has left (it is cut off at 512). */
  overflow: boolean;
  /** Its profile or mode is unknown, so it is drawn as a single address. */
  unknownFootprint: boolean;
  /** Shares at least one address with another fixture, or overflows. */
  conflict: boolean;
}

/** The universes that have patched fixtures, ascending. */
export function usedUniverses(rows: readonly PatchRow[]): number[] {
  const set = new Set<number>();
  for (const row of rows) if (row.universe !== null) set.add(row.universe);
  return [...set].sort((a, b) => a - b);
}

/** Addresses covered by two or more of the blocks, as inclusive runs, ascending. */
export function overlapRuns(blocks: readonly UniverseBlock[]): [number, number][] {
  const coverage = new Uint16Array(UNIVERSE_SIZE + 2);
  for (const block of blocks) {
    for (let a = block.start; a <= block.end; a++) coverage[a] = (coverage[a] ?? 0) + 1;
  }
  const runs: [number, number][] = [];
  let from = 0;
  for (let a = 1; a <= UNIVERSE_SIZE + 1; a++) {
    const over = a <= UNIVERSE_SIZE && (coverage[a] ?? 0) > 1;
    if (over && from === 0) from = a;
    if (!over && from !== 0) {
      runs.push([from, a - 1]);
      from = 0;
    }
  }
  return runs;
}

/** The patched fixtures of one universe as blocks, by start address then fixture number. */
export function blocksOf(rows: readonly PatchRow[], universe: number): UniverseBlock[] {
  const blocks: UniverseBlock[] = [];
  for (const row of rows) {
    if (row.universe !== universe || row.address === null) continue;
    const footprint = Math.max(1, row.footprint);
    const start = Math.min(UNIVERSE_SIZE, Math.max(1, row.address));
    const wanted = row.address + footprint - 1;
    blocks.push({
      row,
      start,
      end: Math.min(UNIVERSE_SIZE, wanted),
      overflow: wanted > UNIVERSE_SIZE,
      unknownFootprint: row.footprint < 1,
      conflict: false,
    });
  }
  blocks.sort((a, b) => a.start - b.start || a.row.number - b.row.number);
  const runs = overlapRuns(blocks);
  for (const block of blocks) {
    block.conflict =
      block.overflow || runs.some(([from, to]) => block.start <= to && block.end >= from);
  }
  return blocks;
}

/** Addresses of a universe that no fixture uses. */
export function freeAddressCount(blocks: readonly UniverseBlock[]): number {
  const used = new Uint8Array(UNIVERSE_SIZE + 1);
  for (const block of blocks) used.fill(1, block.start, block.end + 1);
  let free = 0;
  for (let a = 1; a <= UNIVERSE_SIZE; a++) if (!used[a]) free++;
  return free;
}

/** A piece of an address range that sits in one row of the map. Rows and columns start at 0. */
export interface Segment {
  row: number;
  col: number;
  span: number;
  /** The segment holding the range's first address. */
  first: boolean;
}

/** Cut the inclusive range `start..end` into per-row pieces of a map `columns` wide. */
export function segmentsOf(start: number, end: number, columns: number): Segment[] {
  const segments: Segment[] = [];
  let at = start;
  while (at <= end) {
    const index = at - 1;
    const row = Math.floor(index / columns);
    const col = index % columns;
    const span = Math.min(columns - col, end - at + 1);
    segments.push({ row, col, span, first: at === start });
    at += span;
  }
  return segments;
}

/** The start address nearest to `wanted` that keeps the whole footprint inside the universe. */
export function clampStart(wanted: number, footprint: number): number {
  const last = Math.max(1, UNIVERSE_SIZE - Math.max(1, footprint) + 1);
  return Math.min(last, Math.max(1, Math.round(wanted)));
}

/** `1.001–1.004`, or just `1.001` for a single address. */
export function rangeText(universe: number, start: number, end: number): string {
  return start === end
    ? formatAddress(universe, start)
    : `${formatAddress(universe, start)}–${formatAddress(universe, end)}`;
}

/** A stable hue (0-359) for a fixture type, so every fixture of one type shares a color. */
export function hueOf(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  // Spread over the wheel but stay away from red (0-20, 340-359): red means a conflict.
  return 30 + (hash % 300);
}

/** How many columns fit a map that is `width` px wide. 32 x 16, 16 x 32 or 8 x 64. */
export function columnsForWidth(width: number): 8 | 16 | 32 {
  if (width <= 0) return 32;
  if (width >= 700) return 32;
  if (width >= 380) return 16;
  return 8;
}
