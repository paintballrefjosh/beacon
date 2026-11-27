import { leftToRight } from '../selection-tools.js';
import type { Rect, Vec2 } from './geometry.js';

/** Something on the plan in screen pixels: a centre and a hit radius. */
export interface HitItem {
  id: string;
  /** Screen position (CSS px). */
  x: number;
  y: number;
  /** Hit radius in px (already includes any minimum touch size). */
  r: number;
}

/**
 * The topmost item under `point`. Items later in the list are drawn on top, so they win; among
 * overlapping hits the one whose centre is closest wins when it is clearly closer.
 */
export function hitTest(items: readonly HitItem[], point: Vec2): string | null {
  let best: { id: string; score: number } | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as HitItem;
    const d = Math.hypot(item.x - point.x, item.y - point.y);
    if (d > item.r) continue;
    // Normalised distance: 0 at the centre, 1 at the edge. Later items get a small bonus.
    const score = d / item.r;
    if (!best || score < best.score - 0.35) best = { id: item.id, score };
  }
  return best?.id ?? null;
}

/** Normalise two corners into a rectangle. */
export function rectFromCorners(a: Vec2, b: Vec2): Rect {
  return {
    minX: Math.min(a.x, b.x),
    maxX: Math.max(a.x, b.x),
    minY: Math.min(a.y, b.y),
    maxY: Math.max(a.y, b.y),
  };
}

/**
 * Ids of the items whose centre lies in `rect` (same coordinate space as the items), left to
 * right (and from the top down within a column): a box has no click order, and this is the
 * order a group made from the box gets (SPEC §10.2).
 */
export function lassoSelect(items: readonly HitItem[], rect: Rect): string[] {
  return leftToRight(
    items.filter(
      (i) => i.x >= rect.minX && i.x <= rect.maxX && i.y >= rect.minY && i.y <= rect.maxY,
    ),
  ).map((i) => i.id);
}

/**
 * Combine a lasso result with the existing selection: replace it, or with `additive` keep it
 * and add the newly enclosed ids (in order).
 */
export function applyLasso(
  existing: readonly string[],
  enclosed: readonly string[],
  additive: boolean,
): string[] {
  if (!additive) return [...enclosed];
  const next = [...existing];
  for (const id of enclosed) if (!next.includes(id)) next.push(id);
  return next;
}

/** Greedy label placement: remembers placed rectangles and refuses overlapping ones. */
export class LabelCuller {
  readonly #cell: number;
  readonly #buckets = new Map<string, Rect[]>();

  constructor(cellSize = 64) {
    this.#cell = cellSize;
  }

  #keys(rect: Rect): string[] {
    const keys: string[] = [];
    const x0 = Math.floor(rect.minX / this.#cell);
    const x1 = Math.floor(rect.maxX / this.#cell);
    const y0 = Math.floor(rect.minY / this.#cell);
    const y1 = Math.floor(rect.maxY / this.#cell);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) keys.push(`${x}:${y}`);
    return keys;
  }

  /** Reserve `rect`; false (and nothing reserved) when it overlaps an earlier one. */
  tryPlace(rect: Rect): boolean {
    const keys = this.#keys(rect);
    for (const key of keys) {
      for (const other of this.#buckets.get(key) ?? []) {
        if (
          rect.minX < other.maxX &&
          rect.maxX > other.minX &&
          rect.minY < other.maxY &&
          rect.maxY > other.minY
        ) {
          return false;
        }
      }
    }
    for (const key of keys) {
      const list = this.#buckets.get(key);
      if (list) list.push(rect);
      else this.#buckets.set(key, [rect]);
    }
    return true;
  }
}
