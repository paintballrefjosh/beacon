import { worldToScreen } from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';

/**
 * Group icons on the 2D plan (SPEC §10.2). An icon is a compact label of fixed size in screen
 * pixels, so it reads the same at every zoom: only its position (the center, plan meters) is
 * tied to the room. These are the pure parts: sizes, hit tests and box selection.
 */

/** A group shown on the plan. */
export interface PlanIconItem {
  /** The group id. */
  id: string;
  name: string;
  /** `#rrggbb`, when the group has a color. */
  color?: string | undefined;
  /** Plan meters, the center of the icon. */
  x: number;
  y: number;
  /** The fixtures the group selects (nested groups expanded), for the outline. */
  fixtureIds: readonly string[];
}

/** Ids on the controller's drag list that stand for icons, not fixtures. */
export const ICON_PREFIX = 'icon:';
export const iconKey = (groupId: string): string => `${ICON_PREFIX}${groupId}`;
export const isIconKey = (id: string): boolean => id.startsWith(ICON_PREFIX);
export const groupIdOf = (key: string): string => key.slice(ICON_PREFIX.length);

export const ICON_HEIGHT = 26;
const MIN_WIDTH = 72;
const MAX_WIDTH = 176;
/** Left color chip, group glyph, gaps and the right padding. */
export const ICON_CHIP_PX = 8;
export const ICON_GLYPH_PX = 14;
export const ICON_GAP_PX = 6;
export const ICON_PAD_PX = 8;
/** Average width of a character of the label font (600 weight, 12 px). */
const CHAR_PX = 7.6;
/** Extra reach of the hit area for a finger. */
const TOUCH_SLOP_PX = 8;

/** The on-screen width of an icon: from its name, between a minimum and a maximum. */
export function iconWidth(name: string): number {
  const text = Math.ceil([...name].length * CHAR_PX);
  const width = ICON_CHIP_PX + ICON_GAP_PX + ICON_GLYPH_PX + ICON_GAP_PX + text + ICON_PAD_PX;
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width));
}

/** The icon's rectangle in canvas pixels. */
export function iconRect(view: View, item: Pick<PlanIconItem, 'x' | 'y' | 'name'>): Rect {
  const c = worldToScreen(view, item);
  const w = iconWidth(item.name);
  return {
    minX: c.x - w / 2,
    maxX: c.x + w / 2,
    minY: c.y - ICON_HEIGHT / 2,
    maxY: c.y + ICON_HEIGHT / 2,
  };
}

/** The topmost icon under a canvas point (later items are drawn on top), or `null`. */
export function hitIcon(
  view: View,
  items: readonly PlanIconItem[],
  point: Vec2,
  touch = false,
): string | null {
  const slop = touch ? TOUCH_SLOP_PX : 0;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as PlanIconItem;
    const r = iconRect(view, item);
    if (
      point.x >= r.minX - slop &&
      point.x <= r.maxX + slop &&
      point.y >= r.minY - slop &&
      point.y <= r.maxY + slop
    ) {
      return item.id;
    }
  }
  return null;
}

/** The icons that touch a box in canvas pixels (a box select takes whatever it touches). */
export function iconsInRect(view: View, items: readonly PlanIconItem[], box: Rect): string[] {
  return items
    .filter((item) => {
      const r = iconRect(view, item);
      return r.minX <= box.maxX && r.maxX >= box.minX && r.minY <= box.maxY && r.maxY >= box.minY;
    })
    .map((item) => item.id);
}
