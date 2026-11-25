import { stageArea } from '@beacon/core';
import type { RoomObject, VenuePlan } from '@beacon/core';
import { boundsOf, unionRects } from './geometry.js';
import type { Rect, Vec2 } from './geometry.js';
import { objectBounds } from './room-geometry.js';

/**
 * What the plan frames. The stage is a room object now, so the view follows the room objects
 * and the fixtures; the plan's width and depth (`VenuePlan.widthM` / `depthM`) are only the
 * "default view area" for a venue that has neither.
 */

/** The default view area of a plan: where the stage used to be. */
export function defaultViewArea(plan: Pick<VenuePlan, 'widthM' | 'depthM'>): Rect {
  return { minX: -plan.widthM / 2, maxX: plan.widthM / 2, minY: 0, maxY: plan.depthM };
}

/** The box around all the given room objects; `null` for none. */
export function roomObjectsBounds(objects: readonly RoomObject[]): Rect | null {
  let rect: Rect | null = null;
  for (const object of objects) rect = unionRects(rect, objectBounds(object));
  return rect;
}

/**
 * The rectangle the plan's "fit" frames: every room object, the background image and every
 * fixture; the plan's default view area when there is none of those.
 */
export function contentBounds(
  plan: VenuePlan,
  fixturePoints: readonly Vec2[],
  objects: readonly RoomObject[] = [],
): Rect {
  let rect = unionRects(roomObjectsBounds(objects), boundsOf(fixturePoints));
  const bg = plan.background;
  if (bg) {
    const half = Math.hypot(bg.widthM, bg.heightM) / 2;
    rect = unionRects(rect, {
      minX: bg.x - half,
      maxX: bg.x + half,
      minY: bg.y - half,
      maxY: bg.y + half,
    });
  }
  return rect ?? defaultViewArea(plan);
}

export { stageArea };
