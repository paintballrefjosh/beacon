import { UNIVERSE_SIZE, segmentsOf } from './patch-universe.js';
import type { UniverseBlock } from './patch-universe.js';

/** The universe grid is 32 columns by 16 rows of addresses (512 cells). */
export const GRID_COLUMNS = 32;
export const GRID_ROWS = UNIVERSE_SIZE / GRID_COLUMNS;
/** Gap between cells in px (matches the CSS). */
export const GRID_GAP = 2;
/** Smallest cell edge in px; the grid scrolls sideways when the panel is narrower than this. */
export const MIN_CELL = 24;

/** Row and column (both 0-based) of an address (1-based). */
export function cellPosition(address: number): { row: number; col: number } {
  const index = address - 1;
  return { row: Math.floor(index / GRID_COLUMNS), col: index % GRID_COLUMNS };
}

/** The address under a point, given the bounding box of the grid; `null` outside it. */
export function addressAtPoint(
  x: number,
  y: number,
  box: { left: number; top: number; width: number; height: number },
  gap = GRID_GAP,
): number | null {
  if (box.width <= 0 || box.height <= 0) return null;
  const pitchX = (box.width + gap) / GRID_COLUMNS;
  const pitchY = (box.height + gap) / GRID_ROWS;
  const col = Math.floor((x - box.left) / pitchX);
  const row = Math.floor((y - box.top) / pitchY);
  if (col < 0 || col >= GRID_COLUMNS || row < 0 || row >= GRID_ROWS) return null;
  return row * GRID_COLUMNS + col + 1;
}

/** What one address of the grid shows. */
export interface CellModel {
  /**
   * The fixture the cell is painted for: one that starts here, else the first that covers it.
   * Fixtures that start at an overlapped address stay reachable (see `starts`).
   */
  block: UniverseBlock;
  /** Every fixture covering the cell (two or more is an overlap). */
  owners: string[];
  /** The fixtures whose first address this is (more than one when they are stacked). */
  starts: UniverseBlock[];
  /** Overlapped, or part of a fixture that runs past 512. */
  conflict: boolean;
}

/** A model for each address 1..512 (index = address - 1); `undefined` for a free address. */
export function buildCells(blocks: readonly UniverseBlock[]): (CellModel | undefined)[] {
  const cells: (CellModel | undefined)[] = new Array<CellModel | undefined>(UNIVERSE_SIZE).fill(
    undefined,
  );
  for (const block of blocks) {
    for (let a = block.start; a <= block.end; a++) {
      const existing = cells[a - 1];
      if (existing) {
        existing.owners.push(block.row.id);
        existing.conflict = true;
      } else {
        cells[a - 1] = { block, owners: [block.row.id], starts: [], conflict: block.overflow };
      }
    }
    const first = cells[block.start - 1];
    if (first) first.starts.push(block);
  }
  for (const cell of cells) {
    const starter = cell?.starts[0];
    if (cell && starter) cell.block = starter;
  }
  return cells;
}

/** Where the name label of a fixture sits: the first cell of each row it occupies. */
export interface LabelAnchor {
  address: number;
  /** Cells the label may run across (to the end of the fixture or the row). */
  span: number;
  /** The first cell of the fixture. */
  first: boolean;
}

export function labelAnchors(block: UniverseBlock): LabelAnchor[] {
  return segmentsOf(block.start, block.end, GRID_COLUMNS).map((segment) => ({
    address: segment.row * GRID_COLUMNS + segment.col + 1,
    span: segment.span,
    first: segment.first,
  }));
}

/** Why a footprint does not fit where it was put. */
export type FitReason =
  { kind: 'overflow'; needed: number; left: number } | { kind: 'overlap'; names: string[] };

/** Where a fixture of a given footprint would sit, and whether that works. */
export interface FootprintFit {
  start: number;
  /** Last address, cut off at 512. */
  end: number;
  footprint: number;
  ok: boolean;
  reasons: FitReason[];
}

/**
 * Would `footprint` channels starting at `start` fit among `blocks` (the patched fixtures of
 * one universe)? It does not when it runs past address 512 or shares an address with another
 * fixture (`ignoreId`: the fixture being re-addressed, which does not collide with itself).
 */
export function checkFootprint(
  blocks: readonly UniverseBlock[],
  start: number,
  footprint: number,
  ignoreId?: string,
): FootprintFit {
  const size = Math.max(1, Math.trunc(footprint));
  const first = Math.min(UNIVERSE_SIZE, Math.max(1, Math.trunc(start)));
  const wantedEnd = first + size - 1;
  const end = Math.min(UNIVERSE_SIZE, wantedEnd);
  const reasons: FitReason[] = [];
  if (wantedEnd > UNIVERSE_SIZE) {
    reasons.push({ kind: 'overflow', needed: size, left: UNIVERSE_SIZE - first + 1 });
  }
  const names: string[] = [];
  for (const block of blocks) {
    if (block.row.id === ignoreId) continue;
    if (block.start <= end && block.end >= first && !names.includes(block.row.name)) {
      names.push(block.row.name);
    }
  }
  if (names.length > 0) reasons.push({ kind: 'overlap', names });
  return { start: first, end, footprint: size, ok: reasons.length === 0, reasons };
}

export type ArrowKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown';

/**
 * The fixture an arrow key moves to from `currentId`. Left and right step to the previous and
 * next fixture by address; up and down go to the fixture one grid row above or below the start
 * (the one covering that address, else the nearest by start in that direction).
 */
export function neighbourFixture(
  blocks: readonly UniverseBlock[],
  currentId: string | null,
  key: ArrowKey,
): string | null {
  if (blocks.length === 0) return null;
  const index = currentId === null ? -1 : blocks.findIndex((b) => b.row.id === currentId);
  const current = blocks[index];
  if (!current) {
    const edge = key === 'ArrowLeft' || key === 'ArrowUp' ? blocks[blocks.length - 1] : blocks[0];
    return edge?.row.id ?? null;
  }
  if (key === 'ArrowLeft') return blocks[Math.max(0, index - 1)]?.row.id ?? null;
  if (key === 'ArrowRight') return blocks[Math.min(blocks.length - 1, index + 1)]?.row.id ?? null;
  const down = key === 'ArrowDown';
  const target = current.start + (down ? GRID_COLUMNS : -GRID_COLUMNS);
  const covering = blocks.find(
    (b) => b.row.id !== current.row.id && b.start <= target && b.end >= target,
  );
  if (covering) return covering.row.id;
  // Otherwise the nearest fixture start strictly further in that direction.
  let best: UniverseBlock | undefined;
  for (const block of blocks) {
    if (block.row.id === current.row.id) continue;
    if (down ? block.start <= current.start : block.start >= current.start) continue;
    if (!best || Math.abs(block.start - target) < Math.abs(best.start - target)) best = block;
  }
  return (best ?? current).row.id;
}

/** The universe tabs to show: those in use, those asked for, and `current`, ascending. */
export function tabUniverses(
  used: readonly number[],
  extra: readonly number[],
  current: number,
): number[] {
  const set = new Set<number>([...used, ...extra, current]);
  return [...set].sort((a, b) => a - b);
}
