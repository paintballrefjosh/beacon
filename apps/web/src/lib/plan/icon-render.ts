import { worldToScreen } from './geometry.js';
import type { View } from './geometry.js';
import {
  ICON_CHIP_PX,
  ICON_GAP_PX,
  ICON_GLYPH_PX,
  ICON_HEIGHT,
  ICON_PAD_PX,
  iconRect,
} from './icons.js';
import type { PlanIconItem } from './icons.js';
import type { PlanTheme } from './render.js';

/** A group icon ready to draw. */
export interface RenderIcon extends PlanIconItem {
  /** Selected: in Edit layout, picked; otherwise all its fixtures are selected. */
  selected: boolean;
  /** The pointer is over it. */
  hovered: boolean;
  /** Picked in Edit layout (the plan then draws no resize or rotation handles). */
  pickedInLayout: boolean;
}

/** Group icons and the outline of the fixtures of the ones that are hovered or selected. */
export interface IconsScene {
  items: readonly RenderIcon[];
  /** Fixtures to ring, with the color of the group that owns them. */
  outlines: readonly { fixtureId: string; color: string }[];
}

export interface IconsFrame {
  width: number;
  height: number;
  view: View;
  theme: PlanTheme;
}

const RADIUS = 7;

/** The group glyph (the same three linked dots as the Groups panel), centered on `cx`, `cy`. */
function drawGlyph(ctx: CanvasRenderingContext2D, cx: number, cy: number, color: string): void {
  const r = 2;
  const dots: [number, number][] = [
    [cx - 4.5, cy - 3],
    [cx + 4.5, cy - 3],
    [cx, cy + 4],
  ];
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.moveTo(dots[0]![0], dots[0]![1]);
  ctx.lineTo(dots[1]![0], dots[1]![1]);
  ctx.lineTo(dots[2]![0], dots[2]![1]);
  ctx.closePath();
  ctx.stroke();
  for (const [x, y] of dots) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Fit `text` into `max` pixels with an ellipsis. */
function fitText(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  const chars = [...text];
  while (chars.length > 1) {
    chars.pop();
    const cut = `${chars.join('').trimEnd()}…`;
    if (ctx.measureText(cut).width <= max) return cut;
  }
  return '…';
}

/**
 * Draw the group icons: a rounded label with the group's color as a chip on its left edge, a
 * small group glyph and the name. They are fixed-size in screen pixels, so they read at every
 * zoom, and drawn in the theme's raised surface and text colors so they read on the dark, dim
 * and light themes (the group color is a filled chip, never text on the background). The
 * selected ones come last, so they are on top.
 */
export function drawGroupIcons(
  ctx: CanvasRenderingContext2D,
  frame: IconsFrame,
  scene: IconsScene,
): void {
  const { view, theme, width, height } = frame;
  const margin = 200;
  ctx.save();
  ctx.font = `600 12px ${theme.font}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const ordered = [
    ...scene.items.filter((i) => !i.selected && !i.hovered),
    ...scene.items.filter((i) => i.hovered && !i.selected),
    ...scene.items.filter((i) => i.selected),
  ];
  for (const icon of ordered) {
    const c = worldToScreen(view, icon);
    if (c.x < -margin || c.y < -margin || c.x > width + margin || c.y > height + margin) continue;
    const r = iconRect(view, icon);
    const w = r.maxX - r.minX;
    const color = icon.color ?? theme.textMuted;
    const emphasis = icon.selected || icon.hovered;

    if (icon.selected) {
      ctx.save();
      ctx.fillStyle = theme.accentSoft;
      ctx.beginPath();
      ctx.roundRect(r.minX - 4, r.minY - 4, w + 8, ICON_HEIGHT + 8, RADIUS + 4);
      ctx.fill();
      ctx.restore();
    }

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.35)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 1;
    ctx.fillStyle = theme.raised;
    ctx.beginPath();
    ctx.roundRect(r.minX, r.minY, w, ICON_HEIGHT, RADIUS);
    ctx.fill();
    ctx.restore();

    // The group color as a chip on the left edge, clipped to the rounded shape.
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(r.minX, r.minY, w, ICON_HEIGHT, RADIUS);
    ctx.clip();
    ctx.fillStyle = color;
    ctx.fillRect(r.minX, r.minY, ICON_CHIP_PX, ICON_HEIGHT);
    ctx.restore();

    ctx.beginPath();
    ctx.roundRect(r.minX, r.minY, w, ICON_HEIGHT, RADIUS);
    ctx.lineWidth = icon.selected ? 2.5 : emphasis ? 2 : 1.25;
    ctx.strokeStyle = icon.selected ? theme.accent : emphasis ? theme.text : theme.stageStroke;
    ctx.stroke();
    const glyphX = r.minX + ICON_CHIP_PX + ICON_GAP_PX + ICON_GLYPH_PX / 2;
    drawGlyph(ctx, glyphX, c.y, icon.selected ? theme.accent : theme.textMuted);
    const textX = r.minX + ICON_CHIP_PX + ICON_GAP_PX + ICON_GLYPH_PX + ICON_GAP_PX;
    const room = r.maxX - ICON_PAD_PX - textX;
    ctx.fillStyle = theme.text;
    ctx.fillText(fitText(ctx, icon.name, room), textX, c.y + 0.5);
  }
  ctx.restore();
}

/**
 * Ring the fixtures of the groups that are hovered or selected: a dashed ring in the group
 * color over a solid ring in the plan's background, so it shows on any stage color.
 */
export function drawIconOutlines(
  ctx: CanvasRenderingContext2D,
  frame: IconsFrame,
  scene: IconsScene,
  fixtures: readonly { id: string; x: number; y: number; radius: number }[],
): void {
  if (scene.outlines.length === 0) return;
  const { view, theme } = frame;
  const byId = new Map(fixtures.map((f) => [f.id, f]));
  ctx.save();
  for (const { fixtureId, color } of scene.outlines) {
    const f = byId.get(fixtureId);
    if (!f) continue;
    const c = worldToScreen(view, f);
    const radius = f.radius + 9;
    ctx.setLineDash([]);
    ctx.lineWidth = 4;
    ctx.strokeStyle = theme.bg;
    ctx.beginPath();
    ctx.arc(c.x, c.y, radius, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(c.x, c.y, radius, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}
