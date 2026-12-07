import type { PlanBackground, VenuePlan } from '@beacon/core';
import { facing, niceScaleLength, visibleWorld, worldToScreen } from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';
import type { Glyph } from './glyph.js';
import { drawGroupIcons, drawIconOutlines } from './icon-render.js';
import type { IconsScene } from './icon-render.js';
import { LabelCuller } from './hit-test.js';
import { drawRoomHandles, drawRoomObjects, drawStageDecks } from './room-render.js';
import type { RoomScene } from './room-render.js';
import type { Beam, FixtureLook } from './visual.js';

/** Colors the canvas needs, read from the CSS design tokens so themes apply. */
export interface PlanTheme {
  bg: string;
  /** The raised surface (group icons). */
  raised: string;
  stage: string;
  stageStroke: string;
  grid: string;
  gridMajor: string;
  text: string;
  textMuted: string;
  accent: string;
  accentSoft: string;
  fixtureFill: string;
  fixtureStroke: string;
  /** Strong outline for pale colors on a pale stage (the light theme's text color). */
  fixtureOutline: string;
  danger: string;
  /** The color of the small "Live is holding this fixture" mark. */
  warn: string;
  font: string;
}

export const FALLBACK_THEME: PlanTheme = {
  bg: '#0b0e11',
  raised: '#222a33',
  stage: '#161b21',
  stageStroke: '#3d4a58',
  grid: '#1d242c',
  gridMajor: '#2b3540',
  text: '#e8edf2',
  textMuted: '#9fadba',
  accent: '#ffb84d',
  accentSoft: 'rgba(255, 184, 77, 0.16)',
  fixtureFill: '#2f3b47',
  fixtureStroke: '#9fadba',
  fixtureOutline: '#e8edf2',
  danger: '#ff6b6b',
  warn: '#ffcf5c',
  font: 'system-ui, sans-serif',
};

/** Read the theme from computed CSS custom properties of `element`. */
export function readTheme(element: Element): PlanTheme {
  const style = getComputedStyle(element);
  const get = (name: string, fallback: string): string => {
    const value = style.getPropertyValue(name).trim();
    return value || fallback;
  };
  return {
    bg: get('--bg-sunken', FALLBACK_THEME.bg),
    raised: get('--bg-raised', FALLBACK_THEME.raised),
    stage: get('--bg-surface', FALLBACK_THEME.stage),
    stageStroke: get('--border-strong', FALLBACK_THEME.stageStroke),
    grid: get('--border', FALLBACK_THEME.grid),
    gridMajor: get('--border-strong', FALLBACK_THEME.gridMajor),
    text: get('--text', FALLBACK_THEME.text),
    textMuted: get('--text-muted', FALLBACK_THEME.textMuted),
    accent: get('--accent', FALLBACK_THEME.accent),
    accentSoft: get('--accent-soft', FALLBACK_THEME.accentSoft),
    fixtureFill: get('--bg-active', FALLBACK_THEME.fixtureFill),
    fixtureStroke: get('--text-muted', FALLBACK_THEME.fixtureStroke),
    fixtureOutline: get('--text', FALLBACK_THEME.fixtureOutline),
    danger: get('--danger', FALLBACK_THEME.danger),
    warn: get('--warn', FALLBACK_THEME.warn),
    font: get('--font-sans', FALLBACK_THEME.font),
  };
}

/** Parse `#rgb`, `#rrggbb` or `rgb(r, g, b)` / `rgba(...)` into 0..255 components. */
export function parseCssColor(text: string): [number, number, number] | null {
  const value = text.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex?.[1]) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16)) as [
      number,
      number,
      number,
    ];
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)[\s,]+(\d+(?:\.\d+)?)/i.exec(value);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (v: number) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio of two CSS colors (1..21); 21 when either cannot be parsed. */
export function contrastRatio(a: string, b: string): number {
  const ca = parseCssColor(a);
  const cb = parseCssColor(b);
  if (!ca || !cb) return 21;
  const [hi, lo] = [luminance(ca), luminance(cb)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Below this contrast a lit color needs an outline to read against the stage (WCAG non-text). */
export const MIN_FIXTURE_CONTRAST = 3;

/** A lit fixture whose color is too close to the stage color (white on the light theme). */
function isPaleOnStage(scene: Scene, look: FixtureLook | undefined): boolean {
  return (
    look !== undefined &&
    look.alpha > 0 &&
    contrastRatio(look.css, scene.theme.stage) < MIN_FIXTURE_CONTRAST
  );
}

/** A fixture ready to draw, at its effective (possibly mid-drag) position. */
export interface RenderFixture {
  id: string;
  /** Meters. */
  x: number;
  y: number;
  /** Yaw in degrees (see `facing`). */
  yaw: number;
  glyph: Glyph;
  label: string;
  selected: boolean;
  /** Live (the programmer) holds values on this fixture: it gets a small "L" mark. */
  liveHeld?: boolean;
  /** What the fixture is doing (Live) or would do (Preview); absent = a plain static symbol. */
  look?: FixtureLook;
  /** Where a moving head points; computed by the caller from `look` and the fixture rotation. */
  beam?: Beam | null;
}

export interface Scene {
  /** Canvas size in CSS pixels. */
  width: number;
  height: number;
  view: View;
  plan: VenuePlan;
  fixtures: readonly RenderFixture[];
  /** The decoded background image, once loaded. */
  backgroundImage: CanvasImageSource | null;
  /** Rubber-band rectangle in screen pixels. */
  lasso: Rect | null;
  /** Points picked for scale calibration (plan coordinates). */
  calibration: readonly Vec2[];
  theme: PlanTheme;
  labels: boolean;
  /**
   * Draw the rotation handle of a single selected fixture, with its angle beside it. Only in
   * Edit layout, where the handle can be dragged.
   */
  rotationHandle?: boolean;
  /** Room objects (set pieces) drawn under the fixtures; absent draws none. */
  room?: RoomScene;
  /** Group icons, drawn over the room objects and under the fixtures; absent draws none. */
  icons?: IconsScene;
  /** Translated texts drawn on the canvas. */
  captions: { meters: (value: string) => string };
}

const MIN_GLYPH_RADIUS_PX = 5;
const LABEL_MIN_SCALE = 6;

/** On-screen half size of a glyph (px): the radius of a round one, half the length of a bar. */
export function glyphRadiusPx(glyph: Glyph, scale: number): number {
  const half = (glyph.sizeM * scale) / 2;
  return Math.max(MIN_GLYPH_RADIUS_PX, half);
}

/** An angle in degrees as 0..359 (−90 reads 270). */
function normalizeAngle(deg: number): number {
  return ((Math.round(deg) % 360) + 360) % 360;
}

/** Where the rotation handle of a selected fixture sits on screen. */
export function rotationHandle(
  view: View,
  fixture: Pick<RenderFixture, 'x' | 'y' | 'yaw' | 'glyph'>,
): Vec2 {
  const c = worldToScreen(view, fixture);
  const f = facing(fixture.yaw);
  const d = glyphRadiusPx(fixture.glyph, view.scale) + 22;
  return { x: c.x + f.x * d, y: c.y - f.y * d };
}

function drawBackground(ctx: CanvasRenderingContext2D, scene: Scene, bg: PlanBackground): void {
  const image = scene.backgroundImage;
  if (!image) return;
  const { view } = scene;
  const c = worldToScreen(view, { x: bg.x, y: bg.y });
  ctx.save();
  ctx.globalAlpha = bg.opacity;
  ctx.translate(c.x, c.y);
  // Plan rotation is counter-clockwise on screen; canvas rotation is clockwise.
  ctx.rotate((-bg.rotationDeg * Math.PI) / 180);
  const w = bg.widthM * view.scale;
  const h = bg.heightM * view.scale;
  ctx.drawImage(image, -w / 2, -h / 2, w, h);
  ctx.restore();
}

function drawGrid(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { view, plan, theme, width, height } = scene;
  let step = plan.gridM;
  let guard = 0;
  while (step * view.scale < 8 && guard++ < 20) step *= 2;
  const visible = visibleWorld(view, { width, height });
  const x0 = Math.floor(visible.minX / step);
  const x1 = Math.ceil(visible.maxX / step);
  const y0 = Math.floor(visible.minY / step);
  const y1 = Math.ceil(visible.maxY / step);
  if (x1 - x0 + y1 - y0 > 1200) return;
  ctx.lineWidth = 1;
  for (const major of [false, true]) {
    ctx.strokeStyle = major ? theme.gridMajor : theme.grid;
    ctx.beginPath();
    for (let i = x0; i <= x1; i++) {
      if ((i % 5 === 0) !== major) continue;
      const sx = Math.round(view.x + i * step * view.scale) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, height);
    }
    for (let j = y0; j <= y1; j++) {
      if ((j % 5 === 0) !== major) continue;
      const sy = Math.round(view.y - j * step * view.scale) + 0.5;
      ctx.moveTo(0, sy);
      ctx.lineTo(width, sy);
    }
    ctx.stroke();
  }
}

function drawOrigin(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { view, theme } = scene;
  const o = worldToScreen(view, { x: 0, y: 0 });
  ctx.strokeStyle = theme.accent;
  ctx.fillStyle = theme.accent;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(o.x - 9, o.y);
  ctx.lineTo(o.x + 9, o.y);
  ctx.moveTo(o.x, o.y - 9);
  ctx.lineTo(o.x, o.y + 9);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(o.x, o.y, 3, 0, Math.PI * 2);
  ctx.fill();
}

function drawScaleBar(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { view, theme, height } = scene;
  const meters = niceScaleLength(view.scale);
  const px = meters * view.scale;
  const x = 16;
  const y = height - 18;
  ctx.strokeStyle = theme.text;
  ctx.fillStyle = theme.text;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, y - 5);
  ctx.lineTo(x, y);
  ctx.lineTo(x + px, y);
  ctx.lineTo(x + px, y - 5);
  ctx.stroke();
  ctx.font = `600 11px ${theme.font}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(scene.captions.meters(meters >= 1 ? String(meters) : meters.toFixed(2)), x, y - 7);
}

/** Trace the outline of a glyph, grown by `pad` px (a halo is a bigger body). */
function traceBody(
  ctx: CanvasRenderingContext2D,
  c: Vec2,
  fixture: RenderFixture,
  radius: number,
  scale: number,
  pad: number,
): void {
  const { glyph } = fixture;
  ctx.beginPath();
  if (glyph.kind === 'bar') {
    const thickness = Math.max(8, glyph.widthM * scale);
    const len = radius * 2;
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate((-fixture.yaw * Math.PI) / 180);
    ctx.roundRect(
      -len / 2 - pad,
      -thickness / 2 - pad,
      len + pad * 2,
      thickness + pad * 2,
      Math.min(4, thickness / 2) + pad,
    );
    ctx.restore();
  } else {
    ctx.arc(c.x, c.y, radius + pad, 0, Math.PI * 2);
  }
}

/** Halo of a lit fixture, drawn under every body so it never covers a neighbour's symbol. */
function drawGlow(ctx: CanvasRenderingContext2D, scene: Scene, fixture: RenderFixture): void {
  const look = fixture.look;
  if (!look || look.glow <= 0) return;
  const { view } = scene;
  const c = worldToScreen(view, fixture);
  const radius = glyphRadiusPx(fixture.glyph, view.scale);
  ctx.save();
  ctx.fillStyle = look.css;
  ctx.globalAlpha = 0.55 * look.glow;
  traceBody(ctx, c, fixture, radius, view.scale, radius * 0.9 * look.glow + 2);
  ctx.fill();
  // No ring, whatever the color: the halo is only the glow, and the body's own outline (in the
  // contrast color for a low-contrast color) is what keeps the fixture readable.
  ctx.restore();
}

/** The beam of a lit moving head: a rounded stroke from the lens outwards, in the color. */
function drawBeam(
  ctx: CanvasRenderingContext2D,
  c: Vec2,
  radius: number,
  beam: Beam,
  look: FixtureLook,
  stroke: string,
  outline: string,
): void {
  const f = facing(beam.angleDeg);
  const length = radius * (1.15 + 2.6 * beam.reach);
  const tip = { x: c.x + f.x * length, y: c.y - f.y * length };
  ctx.save();
  ctx.lineCap = 'round';
  if (look.alpha > 0) {
    // The body's outline color (strong for a low-contrast color), on every lit beam alike, so a
    // beam never looks different only because of its color.
    ctx.strokeStyle = outline;
    ctx.lineWidth = Math.max(2.5, radius * 0.55) + 3;
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.lineTo(tip.x, tip.y);
    ctx.stroke();
  }
  if (look.alpha > 0) {
    ctx.strokeStyle = look.css;
    ctx.globalAlpha = Math.max(0.35, look.alpha);
    ctx.lineWidth = Math.max(2.5, radius * 0.55);
  } else {
    // Dark: a thin neutral tick, so the head still shows where it is pointing.
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1.5;
  }
  ctx.beginPath();
  ctx.moveTo(c.x, c.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = look.alpha > 0 ? look.css : stroke;
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, Math.max(2, radius * 0.2), 0, Math.PI * 2);
  ctx.fill();
  if (look.alpha > 0) {
    ctx.strokeStyle = outline;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function drawGlyph(ctx: CanvasRenderingContext2D, scene: Scene, fixture: RenderFixture): number {
  const { view, theme } = scene;
  const c = worldToScreen(view, fixture);
  const { glyph } = fixture;
  const radius = glyphRadiusPx(glyph, view.scale);
  const selected = fixture.selected;
  const look = fixture.look;
  const lit = look !== undefined && look.alpha > 0;
  const pale = isPaleOnStage(scene, look);
  ctx.fillStyle = theme.fixtureFill;
  // One outline for every fixture: the width never depends on the color (1.5 px, 2.5 px when
  // selected). A color too close to the stage's only changes the outline's color, to the strong
  // text color, so the fixture still reads.
  const outline = selected ? theme.accent : pale ? theme.fixtureOutline : theme.fixtureStroke;
  ctx.strokeStyle = outline;
  ctx.lineWidth = selected ? 2.5 : 1.5;

  if (selected) {
    ctx.save();
    ctx.fillStyle = theme.accentSoft;
    ctx.beginPath();
    ctx.arc(c.x, c.y, radius + 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  /** The color over the neutral body; a dark fixture keeps the neutral body and its outline. */
  const tint = () => {
    if (!look || !lit) return;
    ctx.save();
    ctx.fillStyle = look.css;
    ctx.globalAlpha = look.alpha;
    ctx.fill();
    ctx.restore();
  };

  if (glyph.kind === 'bar') {
    const thickness = Math.max(8, glyph.widthM * view.scale);
    ctx.save();
    ctx.translate(c.x, c.y);
    // Axis of a bar at yaw 0 is +x; yaw is counter-clockwise on screen.
    ctx.rotate((-fixture.yaw * Math.PI) / 180);
    const len = radius * 2;
    ctx.beginPath();
    ctx.roundRect(-len / 2, -thickness / 2, len, thickness, Math.min(4, thickness / 2));
    ctx.fill();
    tint();
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.beginPath();
    const segments = Math.min(glyph.cells, Math.max(2, Math.floor(len / 4)));
    for (let i = 1; i < segments; i++) {
      const x = -len / 2 + (len * i) / segments;
      ctx.moveTo(x, -thickness / 2);
      ctx.lineTo(x, thickness / 2);
    }
    ctx.stroke();
    ctx.restore();
    return radius;
  }

  ctx.beginPath();
  ctx.arc(c.x, c.y, radius, 0, Math.PI * 2);
  ctx.fill();
  tint();
  ctx.stroke();

  const mark = selected ? theme.accent : theme.fixtureStroke;
  if (glyph.kind === 'moving') {
    if (look && fixture.beam) {
      drawBeam(
        ctx,
        c,
        radius,
        fixture.beam,
        look,
        mark,
        pale ? theme.fixtureOutline : theme.fixtureStroke,
      );
      ctx.fillStyle = mark;
      ctx.beginPath();
      ctx.arc(c.x, c.y, Math.max(1.5, radius * 0.22), 0, Math.PI * 2);
      ctx.fill();
      return radius * (1.15 + 2.6 * fixture.beam.reach) + 2;
    }
    // Beam-direction tick and a lens dot.
    const f = facing(fixture.yaw);
    const tip = { x: c.x + f.x * radius * 1.7, y: c.y - f.y * radius * 1.7 };
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.lineTo(tip.x, tip.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(tip.x, tip.y, Math.max(2, radius * 0.18), 0, Math.PI * 2);
    ctx.fillStyle = mark;
    ctx.fill();
    ctx.fillStyle = mark;
    ctx.beginPath();
    ctx.arc(c.x, c.y, Math.max(1.5, radius * 0.22), 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.fillStyle = mark;
    ctx.beginPath();
    ctx.arc(c.x, c.y, Math.max(1.5, radius * 0.3), 0, Math.PI * 2);
    ctx.fill();
  }
  return radius * (glyph.kind === 'moving' ? 1.7 : 1);
}

/**
 * The quiet mark for a fixture Live is holding: a dashed ring around the symbol and a small "L"
 * badge at its upper right. Live has priority over cues, so these ignore what a cue says.
 */
function drawLiveMark(ctx: CanvasRenderingContext2D, scene: Scene, fixture: RenderFixture): void {
  const { view, theme } = scene;
  const c = worldToScreen(view, fixture);
  const radius = glyphRadiusPx(fixture.glyph, view.scale);
  ctx.save();
  ctx.strokeStyle = theme.warn;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.arc(c.x, c.y, radius + 4, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  const bx = c.x + (radius + 4) * 0.72;
  const by = c.y - (radius + 4) * 0.72;
  ctx.fillStyle = theme.bg;
  ctx.beginPath();
  ctx.arc(bx, by, 6.5, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = theme.warn;
  ctx.font = `800 9px ${theme.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('L', bx, by + 0.5);
  ctx.restore();
}

/** Draw the whole plan. Pure with respect to the scene: call it whenever the scene changed. */
export function drawPlan(ctx: CanvasRenderingContext2D, scene: Scene): void {
  const { width, height, theme, view, plan } = scene;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = theme.bg;
  ctx.fillRect(0, 0, width, height);

  // The stage is a room object: its deck goes under the background and the grid, its edge over.
  const deckScene = { width, height, view, theme };
  if (scene.room) drawStageDecks(ctx, deckScene, scene.room, 'fill');
  if (plan.background) drawBackground(ctx, scene, plan.background);
  drawGrid(ctx, scene);
  if (scene.room) drawStageDecks(ctx, deckScene, scene.room, 'outline');
  drawOrigin(ctx, scene);

  // One label culler for the whole plan: room names claim their spots first.
  const culler = new LabelCuller();
  if (scene.room) {
    drawRoomObjects(ctx, { width, height, view, theme }, scene.room, culler);
  }

  if (scene.icons) drawGroupIcons(ctx, { width, height, view, theme }, scene.icons);

  const margin = 60;
  const extents = new Map<string, number>();
  const visible: RenderFixture[] = [];
  for (const fixture of scene.fixtures) {
    const c = worldToScreen(view, fixture);
    if (c.x < -margin || c.y < -margin || c.x > width + margin || c.y > height + margin) continue;
    visible.push(fixture);
  }
  for (const fixture of visible) drawGlow(ctx, scene, fixture);
  for (const fixture of visible) extents.set(fixture.id, drawGlyph(ctx, scene, fixture));
  for (const fixture of visible) if (fixture.liveHeld) drawLiveMark(ctx, scene, fixture);
  if (scene.icons) {
    drawIconOutlines(
      ctx,
      { width, height, view, theme },
      scene.icons,
      visible.map((f) => ({
        id: f.id,
        x: f.x,
        y: f.y,
        radius: glyphRadiusPx(f.glyph, view.scale),
      })),
    );
  }

  if (scene.labels && view.scale >= LABEL_MIN_SCALE) {
    ctx.font = `600 11px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    const ordered = [
      ...scene.fixtures.filter((f) => f.selected),
      ...scene.fixtures.filter((f) => !f.selected),
    ];
    for (const fixture of ordered) {
      const extent = extents.get(fixture.id);
      if (extent === undefined || !fixture.label) continue;
      const c = worldToScreen(view, fixture);
      const w = ctx.measureText(fixture.label).width;
      const top = c.y + extent + 3;
      const rect = { minX: c.x - w / 2 - 2, maxX: c.x + w / 2 + 2, minY: top, maxY: top + 14 };
      if (!culler.tryPlace(rect)) continue;
      ctx.lineWidth = 3;
      ctx.strokeStyle = theme.bg;
      ctx.strokeText(fixture.label, c.x, top);
      ctx.fillStyle = fixture.selected ? theme.accent : theme.text;
      ctx.fillText(fixture.label, c.x, top);
    }
  }

  // Handles belong to a lone selection: a fixture and an object selected together have none.
  const selected = scene.fixtures.filter((f) => f.selected);
  const iconsPicked = scene.icons?.items.some((i) => i.selected && i.pickedInLayout) ?? false;
  if (scene.room && selected.length === 0 && !iconsPicked) {
    drawRoomHandles(ctx, { width, height, view, theme }, scene.room);
  }

  // Rotation handle for a single selected fixture.
  const only =
    scene.rotationHandle === true &&
    selected.length === 1 &&
    !(scene.room?.selected.size ?? 0) &&
    !iconsPicked
      ? selected[0]
      : undefined;
  if (only) {
    const c = worldToScreen(view, only);
    const h = rotationHandle(view, only);
    ctx.strokeStyle = theme.accent;
    ctx.fillStyle = theme.bg;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.lineTo(h.x, h.y);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(h.x, h.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    // The angle as a live readout beside the handle (it follows a drag).
    const angle = `${normalizeAngle(only.yaw)}°`;
    ctx.save();
    ctx.font = `600 11px ${theme.font}`;
    ctx.textAlign = h.x >= c.x ? 'left' : 'right';
    ctx.textBaseline = 'middle';
    const x = h.x + (h.x >= c.x ? 10 : -10);
    ctx.lineWidth = 3;
    ctx.strokeStyle = theme.bg;
    ctx.strokeText(angle, x, h.y);
    ctx.fillStyle = theme.accent;
    ctx.fillText(angle, x, h.y);
    ctx.restore();
  }

  if (scene.calibration.length > 0) {
    ctx.strokeStyle = theme.danger;
    ctx.fillStyle = theme.danger;
    ctx.lineWidth = 2;
    const pts = scene.calibration.map((p) => worldToScreen(view, p));
    if (pts.length === 2) {
      ctx.beginPath();
      ctx.moveTo((pts[0] as Vec2).x, (pts[0] as Vec2).y);
      ctx.lineTo((pts[1] as Vec2).x, (pts[1] as Vec2).y);
      ctx.stroke();
    }
    for (const p of pts) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  drawScaleBar(ctx, scene);

  if (scene.lasso) {
    const r = scene.lasso;
    ctx.fillStyle = theme.accentSoft;
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.fillRect(r.minX, r.minY, r.maxX - r.minX, r.maxY - r.minY);
    ctx.strokeRect(r.minX + 0.5, r.minY + 0.5, r.maxX - r.minX, r.maxY - r.minY);
    ctx.setLineDash([]);
  }
}
