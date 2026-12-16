// Turns Vista icon positions into Beacon plan positions (meters; x to the right, y upstage, so the
// top of the Vista view is the largest y). Vista layouts are not to scale, so neither is this.

import type { VistaBlock } from '@beacon/core';
import type { Point } from './show-file.js';

/**
 * `layout.blocks` lists fixtures whose stored position is relative to a grid object on the view (a
 * matrix) rather than to the view itself: `originX`/`originY` is that object's top left corner.
 */
export function layOut(
  stored: ReadonlyMap<number, Point>,
  numbers: Iterable<number>,
  layout: { unitsPerMeter: number; marginM?: number; blocks?: readonly VistaBlock[] },
) {
  const { unitsPerMeter, marginM = 1, blocks = [] } = layout;
  const view = new Map<number, Point>();
  const unplaced: number[] = [];
  for (const number of numbers) {
    const point = stored.get(number);
    if (!point) {
      unplaced.push(number);
      continue;
    }
    const block = blocks.find((b) => number >= b.from && number <= b.to);
    view.set(number, {
      x: point.x + (block?.originX ?? 0),
      y: point.y + (block?.originY ?? 0),
    });
  }

  const xs = [...view.values()].map((p) => p.x);
  const ys = [...view.values()].map((p) => p.y);
  const [minX, maxX] = xs.length > 0 ? [Math.min(...xs), Math.max(...xs)] : [0, 0];
  const [minY, maxY] = ys.length > 0 ? [Math.min(...ys), Math.max(...ys)] : [0, 0];
  const round = (meters: number): number => Math.round(meters * 100) / 100;

  const positions = new Map(
    [...view].map(([number, p]) => [
      number,
      {
        x: round((p.x - (minX + maxX) / 2) / unitsPerMeter),
        y: round((maxY - p.y) / unitsPerMeter + marginM),
        z: 0,
      },
    ]),
  );
  return {
    positions,
    unplaced,
    widthM: Math.ceil((maxX - minX) / unitsPerMeter + 2 * marginM),
    depthM: Math.ceil((maxY - minY) / unitsPerMeter + 2 * marginM),
  };
}
