import type { RoomObject, RoomObjectType } from '@beacon/core';
import { worldToScreen } from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';
import type { LabelCuller } from './hit-test.js';
import {
  handlePoint,
  isLine,
  resizeHandlesFor,
  rotateHandlePoint,
  toWorld,
  vertexPoints,
} from './room-geometry.js';
import type { PlanTheme } from './render.js';

/** An object being drawn with a tool (not yet sent to the server). */
export interface RoomDraft {
  type: RoomObjectType;
  object: RoomObject;
}

/** What the plan draws for the room objects. */
export interface RoomScene {
  /** Objects at their effective (possibly mid-drag) state, in drawing order (back to front). */
  objects: readonly RoomObject[];
  selected: ReadonlySet<string>;
  /** Room edit mode: handles, lock marks and the hover highlight show. */
  active: boolean;
  hover: string | null;
  draft: RoomDraft | null;
  /** Vertices of a polyline being clicked out, in world coordinates. */
  pending: readonly Vec2[];
  /** Where the pointer is (world), for the rubber band of a polyline being drawn. */
  pointer: Vec2 | null;
}

export interface RoomRenderScene {
  width: number;
  height: number;
  view: View;
  theme: PlanTheme;
}

/** Parse `#rrggbb` into 0..255 components. */
function hexRgb(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m?.[1]) return null;
  const n = Number.parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const withAlpha = (color: string, alpha: number): string => {
  const rgb = hexRgb(color);
  return rgb ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})` : color;
};

interface Paint {
  /** Outline and main lines. */
  stroke: string;
  /** Soft body fill. */
  fill: string;
  /** Secondary lines (keys, lattice). */
  detail: string;
  /** Pixel width to local meters. */
  px: (n: number) => number;
}

function paintFor(object: RoomObject, theme: PlanTheme, scale: number): Paint {
  const px = (n: number) => n / scale;
  if (object.color) {
    return {
      stroke: object.color,
      fill: withAlpha(object.color, 0.22),
      detail: withAlpha(object.color, 0.7),
      px,
    };
  }
  return {
    stroke: theme.textMuted,
    fill: withAlpha(hexRgb(theme.text) ? theme.text : '#e8edf2', 0.07),
    detail: theme.textMuted,
    px,
  };
}

/** The smallest drawn size (px) of a bar, so a pipe or a batten stays visible when zoomed out. */
const MIN_BAR_PX = 5;

/** Whether the object's screen box (padded) overlaps the canvas. */
function onScreen(
  object: RoomObject,
  view: View,
  size: { width: number; height: number },
): boolean {
  const c = worldToScreen(view, object);
  const reach =
    (Math.hypot(
      isLine(object.type) ? object.widthM : object.widthM,
      isLine(object.type) ? object.depthM : object.depthM,
    ) /
      2 +
      0.5) *
    view.scale;
  return !(
    c.x + reach < 0 ||
    c.y + reach < 0 ||
    c.x - reach > size.width ||
    c.y - reach > size.height
  );
}

// ---- icons in local meters (y up, front = -y) -------------------------------------------------

function ellipsePath(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
) {
  ctx.moveTo(cx + rx, cy);
  ctx.ellipse(cx, cy, Math.max(rx, 1e-4), Math.max(ry, 1e-4), 0, 0, Math.PI * 2);
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.roundRect(x, y, w, h, Math.min(r, w / 2, h / 2));
}

function fillStroke(ctx: CanvasRenderingContext2D, paint: Paint, width = 1.5) {
  ctx.fill();
  ctx.lineWidth = paint.px(width);
  ctx.strokeStyle = paint.stroke;
  ctx.stroke();
}

function drawRectangle(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint, scale: number) {
  const { widthM: w, depthM: d } = o;
  ctx.beginPath();
  ctx.rect(-w / 2, -d / 2, w, d);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p);
  // A faint inner edge reads as the deck of a riser.
  const inset = p.px(5);
  if (w * scale > 28 && d * scale > 28) {
    ctx.beginPath();
    ctx.rect(-w / 2 + inset, -d / 2 + inset, w - inset * 2, d - inset * 2);
    ctx.lineWidth = p.px(1);
    ctx.strokeStyle = p.detail;
    ctx.globalAlpha = 0.35;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
}

/** A stage deck seen as a draft (placed decks are drawn by `drawStageDecks`). */
function drawStageBody(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  ctx.beginPath();
  ctx.rect(-o.widthM / 2, -o.depthM / 2, o.widthM, o.depthM);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 2);
}

function drawEllipse(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  ctx.beginPath();
  ellipsePath(ctx, 0, 0, o.widthM / 2, o.depthM / 2);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p);
}

function drawLine(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const pts = o.points ?? [];
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo((pts[0] as Vec2).x, (pts[0] as Vec2).y);
  for (const pt of pts.slice(1)) ctx.lineTo(pt.x, pt.y);
  ctx.lineWidth = p.px(o.type === 'polyline' && o.heightM >= 1 ? 4 : 2.5);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.strokeStyle = p.stroke;
  ctx.stroke();
}

function drawTruss(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint, scale: number) {
  const w = o.widthM;
  const d = Math.max(o.depthM, p.px(MIN_BAR_PX * 1.6));
  ctx.beginPath();
  ctx.rect(-w / 2, -d / 2, w, d);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p);
  // The lattice: a zig-zag between the two chords, one bay about as long as the truss is deep.
  const pitch = Math.max(d, p.px(8));
  const bays = Math.floor(w / pitch);
  if (bays >= 2 && bays < 400) {
    const step = w / bays;
    ctx.beginPath();
    ctx.moveTo(-w / 2, -d / 2);
    for (let i = 0; i < bays; i++) {
      const x1 = -w / 2 + (i + 1) * step;
      ctx.lineTo(x1, i % 2 === 0 ? d / 2 : -d / 2);
    }
    ctx.lineWidth = p.px(1);
    ctx.strokeStyle = p.detail;
    ctx.stroke();
  }
  if (scale * w > 40) {
    // End plates.
    ctx.beginPath();
    ctx.moveTo(-w / 2, -d / 2);
    ctx.lineTo(-w / 2, d / 2);
    ctx.moveTo(w / 2, -d / 2);
    ctx.lineTo(w / 2, d / 2);
    ctx.lineWidth = p.px(2.5);
    ctx.strokeStyle = p.stroke;
    ctx.stroke();
  }
}

function drawBatten(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const d = Math.max(o.depthM, p.px(MIN_BAR_PX));
  ctx.beginPath();
  ctx.rect(-w / 2, -d / 2, w, d);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p);
  // Hanging points every so often.
  const every = Math.max(1, w / Math.max(2, Math.round(w / 1.5)));
  ctx.beginPath();
  for (let x = -w / 2 + every / 2; x < w / 2; x += every) {
    ctx.moveTo(x + d * 0.18, 0);
    ctx.arc(x, 0, d * 0.18, 0, Math.PI * 2);
  }
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
}

function drawPipe(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const t = Math.max(o.depthM, p.px(3));
  ctx.beginPath();
  ctx.moveTo(-w / 2, 0);
  ctx.lineTo(w / 2, 0);
  ctx.lineWidth = t;
  ctx.lineCap = 'round';
  ctx.strokeStyle = p.stroke;
  ctx.globalAlpha = 0.85;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.lineCap = 'butt';
  // Ring marks at the ends.
  ctx.beginPath();
  for (const x of [-w / 2 + t * 0.9, w / 2 - t * 0.9]) {
    ctx.moveTo(x + t * 1.1, 0);
    ctx.arc(x, 0, t * 1.1, 0, Math.PI * 2);
  }
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
}

function drawPerson(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const d = o.depthM;
  // Shoulders, a head and a small mark at the front (the side the person faces).
  ctx.beginPath();
  ellipsePath(ctx, 0, d * 0.04, w / 2, d * 0.36);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.75);
  ctx.beginPath();
  ellipsePath(ctx, 0, -d * 0.02, Math.min(w, d) * 0.27, Math.min(w, d) * 0.27);
  ctx.fillStyle = p.stroke;
  ctx.globalAlpha = 0.55;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.moveTo(-w * 0.14, -d * 0.4);
  ctx.lineTo(0, -d * 0.52);
  ctx.lineTo(w * 0.14, -d * 0.4);
  ctx.lineWidth = p.px(1.75);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = p.stroke;
  ctx.stroke();
}

function chairPath(ctx: CanvasRenderingContext2D, cx: number, w: number, d: number) {
  // Seat and a back on the upstage side.
  roundRectPath(ctx, cx - w * 0.42, -d * 0.5, w * 0.84, d * 0.74, Math.min(w, d) * 0.14);
  ctx.moveTo(cx - w * 0.46, d * 0.36);
  ctx.lineTo(cx + w * 0.46, d * 0.36);
}

function drawChair(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  ctx.beginPath();
  chairPath(ctx, 0, o.widthM, o.depthM);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.5);
}

function drawChairRow(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint, scale: number) {
  const count = o.count ?? 1;
  const spacing = o.spacingM ?? o.widthM / count;
  const d = o.depthM;
  const chairW = spacing * 0.9;
  if (chairW * scale < 4) {
    ctx.beginPath();
    ctx.rect(-o.widthM / 2, -d / 2, o.widthM, d);
    ctx.fillStyle = p.fill;
    fillStroke(ctx, p);
    return;
  }
  ctx.beginPath();
  for (let i = 0; i < count; i++) chairPath(ctx, -o.widthM / 2 + spacing * (i + 0.5), chairW, d);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.25);
}

function drawDrumKit(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const d = o.depthM;
  const s = Math.min(w, d);
  // The rug.
  ctx.beginPath();
  roundRectPath(ctx, -w / 2, -d / 2, w, d, s * 0.08);
  ctx.setLineDash([p.px(5), p.px(4)]);
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.globalAlpha = 0.5;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
  const drum = (x: number, y: number, r: number, ring = true) => {
    ctx.beginPath();
    ellipsePath(ctx, x * w, y * d, r * s, r * s);
    ctx.fillStyle = p.fill;
    fillStroke(ctx, p, 1.5);
    if (ring) {
      ctx.beginPath();
      ellipsePath(ctx, x * w, y * d, r * s * 0.62, r * s * 0.62);
      ctx.lineWidth = p.px(1);
      ctx.strokeStyle = p.detail;
      ctx.stroke();
    }
  };
  const cymbal = (x: number, y: number, r: number) => {
    ctx.beginPath();
    ellipsePath(ctx, x * w, y * d, r * s, r * s);
    ctx.lineWidth = p.px(1.25);
    ctx.strokeStyle = p.stroke;
    ctx.globalAlpha = 0.8;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(x * w - r * s * 0.25, y * d);
    ctx.lineTo(x * w + r * s * 0.25, y * d);
    ctx.moveTo(x * w, y * d - r * s * 0.25);
    ctx.lineTo(x * w, y * d + r * s * 0.25);
    ctx.lineWidth = p.px(1);
    ctx.stroke();
  };
  // Kick drum (seen from above it is a rounded box pointing at the audience).
  ctx.beginPath();
  roundRectPath(ctx, -0.17 * s, -0.3 * d, 0.34 * s, 0.26 * s, 0.05 * s);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.5);
  drum(-0.12, 0.0, 0.13); // snare
  drum(-0.1, -0.24, 0.1, false);
  drum(0.12, -0.2, 0.1, false); // toms
  drum(0.33, 0.05, 0.14); // floor tom
  cymbal(-0.33, -0.2, 0.12); // hi-hat
  cymbal(-0.3, 0.25, 0.14); // crash
  cymbal(0.33, 0.32, 0.15); // ride
  // The throne.
  ctx.beginPath();
  ellipsePath(ctx, 0, 0.3 * d, 0.1 * s, 0.1 * s);
  ctx.fillStyle = p.stroke;
  ctx.globalAlpha = 0.35;
  ctx.fill();
  ctx.globalAlpha = 1;
}

function drawPiano(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint, scale: number) {
  const w = o.widthM;
  const d = o.depthM;
  // A grand: keys on the front (downstage) edge, the curved tail upstage.
  ctx.beginPath();
  ctx.moveTo(-w / 2, -d / 2);
  ctx.lineTo(w / 2, -d / 2);
  ctx.lineTo(w / 2, d * 0.02);
  ctx.bezierCurveTo(w / 2, d * 0.32, w * 0.2, d / 2, -w * 0.12, d / 2);
  ctx.lineTo(-w / 2, d / 2);
  ctx.closePath();
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.75);
  const keyH = d * 0.13;
  ctx.beginPath();
  ctx.rect(-w / 2, -d / 2, w, keyH);
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
  if (w * scale > 40) {
    const keys = Math.max(8, Math.min(36, Math.round((w * scale) / 6)));
    ctx.beginPath();
    for (let i = 1; i < keys; i++) {
      const x = -w / 2 + (w * i) / keys;
      ctx.moveTo(x, -d / 2);
      ctx.lineTo(x, -d / 2 + keyH);
    }
    ctx.globalAlpha = 0.6;
    ctx.stroke();
    ctx.globalAlpha = 1;
  }
  // The lid's hinge line.
  ctx.beginPath();
  ctx.moveTo(-w / 2 + w * 0.06, -d / 2 + keyH * 1.5);
  ctx.lineTo(w / 2 - w * 0.06, -d / 2 + keyH * 1.5);
  ctx.lineWidth = p.px(1);
  ctx.globalAlpha = 0.4;
  ctx.stroke();
  ctx.globalAlpha = 1;
}

function drawKeyboard(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint, scale: number) {
  const w = o.widthM;
  const d = o.depthM;
  ctx.beginPath();
  roundRectPath(ctx, -w / 2, -d / 2, w, d, d * 0.12);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.5);
  const keyH = d * 0.52;
  ctx.beginPath();
  ctx.rect(-w / 2 + w * 0.04, -d / 2 + d * 0.06, w * 0.92, keyH);
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
  const keys = Math.max(6, Math.min(40, Math.round((w * 0.92 * scale) / 5)));
  ctx.beginPath();
  for (let i = 1; i < keys; i++) {
    const x = -w / 2 + w * 0.04 + (w * 0.92 * i) / keys;
    ctx.moveTo(x, -d / 2 + d * 0.06);
    ctx.lineTo(x, -d / 2 + d * 0.06 + keyH);
  }
  ctx.globalAlpha = 0.6;
  ctx.stroke();
  ctx.globalAlpha = 1;
  // Knobs.
  ctx.beginPath();
  for (let i = 0; i < 3; i++) {
    const x = w * (0.18 - i * 0.09);
    ctx.moveTo(x + d * 0.05, d * 0.3);
    ctx.arc(x, d * 0.3, d * 0.05, 0, Math.PI * 2);
  }
  ctx.stroke();
}

function drawPodium(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const d = o.depthM;
  ctx.beginPath();
  roundRectPath(ctx, -w / 2, -d / 2, w, d, Math.min(w, d) * 0.08);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.75);
  // The sloped reading top and the gooseneck microphone.
  ctx.beginPath();
  ctx.moveTo(-w * 0.38, d * 0.3);
  ctx.lineTo(-w * 0.3, -d * 0.2);
  ctx.lineTo(w * 0.3, -d * 0.2);
  ctx.lineTo(w * 0.38, d * 0.3);
  ctx.closePath();
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
  ctx.beginPath();
  ellipsePath(ctx, 0, -d * 0.34, Math.min(w, d) * 0.07, Math.min(w, d) * 0.07);
  ctx.fillStyle = p.stroke;
  ctx.fill();
}

function drawScreen(ctx: CanvasRenderingContext2D, o: RoomObject, p: Paint) {
  const w = o.widthM;
  const d = Math.max(o.depthM, p.px(MIN_BAR_PX));
  ctx.beginPath();
  ctx.rect(-w / 2, -d / 2, w, d);
  ctx.fillStyle = p.fill;
  fillStroke(ctx, p, 1.5);
  // The picture side (downstage): a row of short ticks and two end feet.
  ctx.beginPath();
  const ticks = Math.max(2, Math.min(40, Math.round(w / 0.25)));
  for (let i = 0; i <= ticks; i++) {
    const x = -w / 2 + (w * i) / ticks;
    ctx.moveTo(x, -d / 2);
    ctx.lineTo(x, -d / 2 - p.px(4));
  }
  ctx.lineWidth = p.px(1);
  ctx.strokeStyle = p.detail;
  ctx.stroke();
  ctx.beginPath();
  for (const x of [-w / 2, w / 2]) {
    ctx.moveTo(x, -d / 2);
    ctx.lineTo(x, d / 2 + p.px(5));
  }
  ctx.lineWidth = p.px(2);
  ctx.strokeStyle = p.stroke;
  ctx.stroke();
}

function drawObjectBody(
  ctx: CanvasRenderingContext2D,
  o: RoomObject,
  paint: Paint,
  scale: number,
): void {
  switch (o.type) {
    case 'stage':
      return drawStageBody(ctx, o, paint);
    case 'rectangle':
      return drawRectangle(ctx, o, paint, scale);
    case 'ellipse':
      return drawEllipse(ctx, o, paint);
    case 'line':
    case 'polyline':
      return drawLine(ctx, o, paint);
    case 'truss':
      return drawTruss(ctx, o, paint, scale);
    case 'batten':
      return drawBatten(ctx, o, paint);
    case 'pipe':
      return drawPipe(ctx, o, paint);
    case 'person':
      return drawPerson(ctx, o, paint);
    case 'chair':
      return drawChair(ctx, o, paint);
    case 'chair-row':
      return drawChairRow(ctx, o, paint, scale);
    case 'drum-kit':
      return drawDrumKit(ctx, o, paint);
    case 'piano':
      return drawPiano(ctx, o, paint, scale);
    case 'keyboard':
      return drawKeyboard(ctx, o, paint, scale);
    case 'podium':
      return drawPodium(ctx, o, paint);
    case 'screen':
      return drawScreen(ctx, o, paint);
    case 'label':
      return;
  }
}

/** Draw one object in its own frame: meters, y up, front toward -y. */
function drawObject(
  ctx: CanvasRenderingContext2D,
  o: RoomObject,
  scene: RoomRenderScene,
  alpha = 1,
): void {
  const { view, theme } = scene;
  const c = worldToScreen(view, o);
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate((-o.rotationDeg * Math.PI) / 180);
  // A person is a marker: it stays readable when the plan is zoomed out.
  const k = o.type === 'person' ? Math.max(1, 17 / (Math.max(o.widthM, o.depthM) * view.scale)) : 1;
  const scale = view.scale * k;
  ctx.scale(scale, -scale);
  ctx.globalAlpha = alpha;
  drawObjectBody(ctx, o, paintFor(o, theme, scale), scale);
  ctx.restore();
}

/** Where the name of an object is drawn on screen: under it, or in it for a label. */
function nameAnchor(o: RoomObject, view: View): { x: number; y: number; half: number } {
  const c = worldToScreen(view, o);
  const rad = (o.rotationDeg * Math.PI) / 180;
  // The lowest point of the rotated box, on screen.
  const hw = (o.widthM / 2) * view.scale;
  const hd = (o.depthM / 2) * view.scale;
  const half = Math.abs(hw * Math.sin(rad)) + Math.abs(hd * Math.cos(rad));
  return { x: c.x, y: c.y, half };
}

/**
 * The stage decks (`stage` objects): the floor of the plan. `'fill'` is drawn first, under the
 * background image and the grid; `'outline'` after the grid so the edge stays crisp. Both are
 * drawn in drawing order; a deck with a color of its own is tinted with it.
 */
export function drawStageDecks(
  ctx: CanvasRenderingContext2D,
  scene: RoomRenderScene,
  room: RoomScene,
  pass: 'fill' | 'outline',
): void {
  const { view, theme, width, height } = scene;
  for (const o of room.objects) {
    if (o.type !== 'stage' || !onScreen(o, view, { width, height })) continue;
    const c = worldToScreen(view, o);
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate((-o.rotationDeg * Math.PI) / 180);
    const w = o.widthM * view.scale;
    const d = o.depthM * view.scale;
    if (pass === 'fill') {
      ctx.fillStyle = o.color ? withAlpha(o.color, 0.3) : theme.stage;
      ctx.globalAlpha = o.color ? 1 : 0.55;
      ctx.fillRect(-w / 2, -d / 2, w, d);
    } else {
      ctx.strokeStyle = o.color ?? theme.stageStroke;
      ctx.lineWidth = 2;
      ctx.strokeRect(-w / 2, -d / 2, w, d);
    }
    ctx.restore();
  }
}

/** The room objects, drawn under the fixtures. */
export function drawRoomObjects(
  ctx: CanvasRenderingContext2D,
  scene: RoomRenderScene,
  room: RoomScene,
  culler: LabelCuller,
): void {
  const { view, theme, width, height } = scene;
  const visible = room.objects.filter((o) => onScreen(o, view, { width, height }));

  for (const o of visible) {
    // Labels are text, stage decks are the floor (drawn by `drawStageDecks`).
    if (o.type === 'label' || o.type === 'stage') continue;
    const tiny = Math.max(o.widthM, o.depthM) * view.scale < 2;
    if (tiny && !isLine(o.type)) {
      const c = worldToScreen(view, o);
      ctx.fillStyle = theme.textMuted;
      ctx.fillRect(c.x - 1, c.y - 1, 2, 2);
      continue;
    }
    drawObject(ctx, o, scene);
  }

  // Selection and hover outlines sit under the labels but over the bodies.
  if (room.active) {
    for (const o of visible) {
      if (room.hover === o.id && !room.selected.has(o.id))
        outline(ctx, o, scene, theme.accent, 0.55);
    }
  }
  for (const o of visible) if (room.selected.has(o.id)) outline(ctx, o, scene, theme.accent, 1);

  // Text labels: the text is the object.
  for (const o of visible) {
    if (o.type !== 'label') continue;
    drawTextObject(ctx, o, scene, room.selected.has(o.id) || (room.active && room.hover === o.id));
  }

  // Names go under the objects. Selected ones first so they win a crowded spot.
  if (view.scale >= 5) {
    ctx.font = `600 11px ${theme.font}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.lineJoin = 'round';
    const named = visible.filter((o) => o.type !== 'label' && o.name);
    const ordered = [
      ...named.filter((o) => room.selected.has(o.id)),
      ...named.filter((o) => !room.selected.has(o.id)),
    ];
    for (const o of ordered) {
      const a = nameAnchor(o, view);
      const w = ctx.measureText(o.name).width;
      const top = a.y + Math.max(a.half, 4) + 3;
      const rect: Rect = {
        minX: a.x - w / 2 - 2,
        maxX: a.x + w / 2 + 2,
        minY: top,
        maxY: top + 14,
      };
      if (!culler.tryPlace(rect)) continue;
      ctx.lineWidth = 3;
      ctx.strokeStyle = theme.bg;
      ctx.strokeText(o.name, a.x, top);
      ctx.fillStyle = room.selected.has(o.id) ? theme.accent : theme.text;
      ctx.fillText(o.name, a.x, top);
    }
  }

  if (room.active) {
    for (const o of visible) if (o.locked) drawLock(ctx, o, scene);
  }

  if (room.draft) drawObject(ctx, room.draft.object, scene, 0.8);
  if (room.draft) outline(ctx, room.draft.object, scene, theme.accent, 0.9);
  if (room.pending.length > 0) drawPending(ctx, room, scene);
}

function drawTextObject(
  ctx: CanvasRenderingContext2D,
  o: RoomObject,
  scene: RoomRenderScene,
  emphasized: boolean,
): void {
  const { view, theme } = scene;
  const c = worldToScreen(view, o);
  const size = Math.max(8, o.depthM * view.scale * 0.9);
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate((-o.rotationDeg * Math.PI) / 180);
  ctx.font = `700 ${size}px ${theme.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3;
  ctx.strokeStyle = theme.bg;
  const text = o.name || '…';
  ctx.strokeText(text, 0, 0);
  ctx.fillStyle = emphasized ? theme.accent : (o.color ?? theme.text);
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

/** The outline of an object's box (or of its line), in screen space. */
function outline(
  ctx: CanvasRenderingContext2D,
  o: RoomObject,
  scene: RoomRenderScene,
  color: string,
  alpha: number,
): void {
  const { view } = scene;
  const c = worldToScreen(view, o);
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate((-o.rotationDeg * Math.PI) / 180);
  ctx.scale(view.scale, -view.scale);
  const px = (n: number) => n / view.scale;
  ctx.globalAlpha = alpha;
  ctx.strokeStyle = color;
  ctx.lineWidth = px(2);
  ctx.setLineDash([px(6), px(3)]);
  if (isLine(o.type) && o.points) {
    ctx.beginPath();
    ctx.moveTo((o.points[0] as Vec2).x, (o.points[0] as Vec2).y);
    for (const p of o.points.slice(1)) ctx.lineTo(p.x, p.y);
    ctx.lineWidth = px(6);
    ctx.setLineDash([]);
    ctx.globalAlpha = alpha * 0.28;
    ctx.stroke();
  } else {
    const pad = px(3);
    const minD = px(MIN_BAR_PX + 2);
    const d = Math.max(o.depthM, minD);
    ctx.beginPath();
    ctx.rect(-o.widthM / 2 - pad, -d / 2 - pad, o.widthM + pad * 2, d + pad * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawLock(ctx: CanvasRenderingContext2D, o: RoomObject, scene: RoomRenderScene): void {
  const { view, theme } = scene;
  const a = nameAnchor(o, view);
  const x = a.x + (Math.abs(o.widthM * view.scale) / 2) * 0.9 + 4;
  const y = a.y - a.half - 6;
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = theme.bg;
  ctx.strokeStyle = theme.textMuted;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.roundRect(-4, 0, 8, 6, 1);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, 0, 2.6, Math.PI, 0);
  ctx.stroke();
  ctx.restore();
}

function drawPending(ctx: CanvasRenderingContext2D, room: RoomScene, scene: RoomRenderScene): void {
  const { view, theme } = scene;
  const pts = room.pending.map((p) => worldToScreen(view, p));
  ctx.save();
  ctx.strokeStyle = theme.accent;
  ctx.fillStyle = theme.accent;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo((pts[0] as Vec2).x, (pts[0] as Vec2).y);
  for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
  if (room.pointer) {
    const to = worldToScreen(view, room.pointer);
    ctx.setLineDash([6, 4]);
    ctx.lineTo(to.x, to.y);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  for (const p of pts) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Resize, vertex and rotation handles of the single selected object, drawn on top. */
export function drawRoomHandles(
  ctx: CanvasRenderingContext2D,
  scene: RoomRenderScene,
  room: RoomScene,
): void {
  if (!room.active || room.selected.size !== 1) return;
  const object = room.objects.find((o) => room.selected.has(o.id));
  if (!object || object.locked) return;
  const { view, theme } = scene;
  ctx.save();
  ctx.fillStyle = theme.bg;
  ctx.strokeStyle = theme.accent;
  ctx.lineWidth = 1.5;
  if (isLine(object.type)) {
    for (const p of vertexPoints(object)) {
      const s = worldToScreen(view, p);
      ctx.beginPath();
      ctx.arc(s.x, s.y, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  } else {
    for (const handle of resizeHandlesFor(object)) {
      const s = worldToScreen(view, handlePoint(object, handle));
      ctx.beginPath();
      ctx.rect(s.x - 4, s.y - 4, 8, 8);
      ctx.fill();
      ctx.stroke();
    }
  }
  // Rotation handle on a stem from the back edge.
  const back = worldToScreen(view, toWorld(object, { x: 0, y: object.depthM / 2 }));
  const knob = worldToScreen(view, rotateHandlePoint(object, view.scale));
  ctx.beginPath();
  ctx.moveTo(back.x, back.y);
  ctx.lineTo(knob.x, knob.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(knob.x, knob.y, 6, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
