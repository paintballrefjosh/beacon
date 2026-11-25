import {
  distance,
  normalizeDeg,
  panBy,
  screenToWorld,
  worldToScreen,
  yawFromVector,
  zoomAt,
} from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';
import { dragPositions, nudge, rotateYaw, snapValue } from './edit.js';
import type { PlanPoint } from './edit.js';
import type { Glyph } from './glyph.js';
import { applyLasso, hitTest, lassoSelect, rectFromCorners } from './hit-test.js';
import type { HitItem } from './hit-test.js';
import type { MoveEntry, MoveSender } from './move-sender.js';
import { glyphRadiusPx, rotationHandle } from './render.js';
import type { RoomEditor, RoomPointerInput } from './room-editor.js';

/** A fixture as the controller sees it. */
export interface PlanItem {
  id: string;
  /** Meters. */
  x: number;
  y: number;
  /** Yaw in degrees. */
  yaw: number;
  glyph: Glyph;
}

export type PlanTool = 'pan' | 'box';

export interface ControllerHost {
  /** Positions as the server knows them. */
  items(): readonly PlanItem[];
  selection(): readonly string[];
  select(ids: string[]): void;
  settings(): { gridM: number; snap: boolean; canEdit: boolean; tool: PlanTool };
  sender: Pick<MoveSender, 'push' | 'flush' | 'cancel'>;
  /** Something visible changed: schedule a redraw. */
  changed(): void;
  /** While picking calibration points: return true to swallow a click at this plan point. */
  pick?(point: Vec2): boolean;
  calibrating?(): boolean;
  /** The room object editor (room edit mode); it sees presses before and after the fixtures. */
  room?(): RoomEditor | null;
}

export interface PointerInput {
  id: number;
  /** Position inside the canvas, CSS pixels. */
  x: number;
  y: number;
  button: number;
  pointerType: string;
  shift: boolean;
  /** Ctrl or Cmd. */
  ctrl: boolean;
  alt: boolean;
  /** The Space bar is held: a drag pans, whatever the tool (and even from a fixture). */
  space?: boolean;
}

type Mode =
  | { kind: 'idle' }
  | { kind: 'pan'; last: Vec2; moved: boolean; start: Vec2; clearOnClick: boolean }
  | { kind: 'pinch'; lastMid: Vec2; lastDist: number }
  | { kind: 'lasso'; start: Vec2; current: Vec2; additive: boolean; base: readonly string[] }
  | {
      kind: 'drag';
      start: Vec2;
      anchor: string;
      origin: PlanPoint[];
      moved: boolean;
      collapseTo: string | null;
    }
  | { kind: 'rotate'; id: string; moved: boolean; start: number }
  | { kind: 'room' };

/** Pixels a pointer must travel before a press becomes a drag. */
const DRAG_THRESHOLD_PX = 4;
const TOUCH_THRESHOLD_PX = 8;
const MIN_HIT_PX = 14;
const TOUCH_HIT_PX = 24;
/** How long a preview position outlives the last send waiting for the server's echo. */
const SETTLE_MS = 2500;
const ROTATE_STEP_DEG = 15;
const FINE_NUDGE_M = 0.1;

/**
 * The 2D plan's interaction logic, free of React and the DOM: pan, zoom, pinch, selection,
 * rubber band, drag with snapping, rotation, nudging. Positions being edited live in
 * `overlay` (optimistic) and are sent through the {@link MoveSender}; the overlay yields to the
 * server's values once they match (or after a timeout).
 */
export class PlanController {
  view: View = { x: 0, y: 0, scale: 40 };
  size = { width: 800, height: 600 };
  /** Optimistic positions (meters) and yaws by fixture id. */
  readonly overlay = new Map<string, { x: number; y: number; yaw: number }>();
  lasso: Rect | null = null;
  hover: string | null = null;
  /** The last press ended a pan that moved (a right-drag must not open a context menu). */
  panned = false;
  #mode: Mode = { kind: 'idle' };
  readonly #pointers = new Map<number, Vec2>();
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #host: ControllerHost;

  constructor(host: ControllerHost) {
    this.#host = host;
  }

  get mode(): Mode['kind'] {
    return this.#mode.kind;
  }

  dispose(): void {
    clearTimeout(this.#settleTimer);
  }

  // ---- derived data ---------------------------------------------------------------------

  /** Items at their effective positions (overlay over server). */
  effectiveItems(): PlanItem[] {
    return this.#host.items().map((item) => {
      const o = this.overlay.get(item.id);
      return o ? { ...item, x: o.x, y: o.y, yaw: o.yaw } : item;
    });
  }

  #hitItems(touch: boolean): HitItem[] {
    const min = touch ? TOUCH_HIT_PX : MIN_HIT_PX;
    return this.effectiveItems().map((item) => {
      const c = worldToScreen(this.view, item);
      return {
        id: item.id,
        x: c.x,
        y: c.y,
        r: Math.max(min, glyphRadiusPx(item.glyph, this.view.scale)),
      };
    });
  }

  /** Is `point` (screen px) on the rotation handle of the single selected fixture? */
  #handleHit(point: Vec2, touch: boolean): string | null {
    const selection = this.#host.selection();
    const id = selection.length === 1 ? selection[0] : undefined;
    if (!id) return null;
    const item = this.effectiveItems().find((i) => i.id === id);
    if (!item) return null;
    const h = rotationHandle(this.view, item);
    return distance(h, point) <= (touch ? 18 : 10) ? id : null;
  }

  toWorld(point: Vec2): Vec2 {
    return screenToWorld(this.view, point);
  }

  // ---- view -----------------------------------------------------------------------------

  setSize(width: number, height: number): void {
    this.size = { width, height };
    this.#host.changed();
  }

  /** True once the user panned or zoomed; until then the canvas keeps the whole plan in frame. */
  viewAdjusted = false;

  setView(view: View): void {
    this.view = view;
    this.viewAdjusted = false;
    this.#host.changed();
  }

  wheel(point: Vec2, deltaY: number, ctrl: boolean): void {
    const factor = Math.exp(-deltaY * (ctrl ? 0.01 : 0.0015));
    this.view = zoomAt(this.view, point, factor);
    this.viewAdjusted = true;
    this.#host.changed();
  }

  zoomBy(factor: number): void {
    this.view = zoomAt(this.view, { x: this.size.width / 2, y: this.size.height / 2 }, factor);
    this.viewAdjusted = true;
    this.#host.changed();
  }

  // ---- pointer --------------------------------------------------------------------------

  pointerDown(e: PointerInput): void {
    const touch = e.pointerType === 'touch';
    this.#pointers.set(e.id, { x: e.x, y: e.y });
    this.panned = false;

    if (this.#pointers.size >= 2) {
      this.#cancelGesture(true);
      const [a, b] = [...this.#pointers.values()] as [Vec2, Vec2];
      this.#mode = {
        kind: 'pinch',
        lastMid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
        lastDist: Math.max(distance(a, b), 1),
      };
      return;
    }

    const point = { x: e.x, y: e.y };
    const settings = this.#host.settings();

    if (e.button === 1 || e.button === 2 || e.space) {
      this.#mode = { kind: 'pan', last: point, moved: true, start: point, clearOnClick: false };
      return;
    }

    if (this.#host.calibrating?.()) {
      this.#mode = { kind: 'pan', last: point, moved: false, start: point, clearOnClick: false };
      return;
    }

    const room = this.#host.room?.() ?? null;
    const roomInput: RoomPointerInput = {
      x: e.x,
      y: e.y,
      shift: e.shift,
      ctrl: e.ctrl,
      alt: e.alt,
      touch,
    };
    if (room?.active && room.capture(point, roomInput)) {
      this.#mode = { kind: 'room' };
      return;
    }

    if (settings.canEdit) {
      const handle = this.#handleHit(point, touch);
      if (handle) {
        this.#mode = { kind: 'rotate', id: handle, moved: false, start: 0 };
        return;
      }
    }

    const hit = hitTest(this.#hitItems(touch), point);
    if (hit) {
      this.#pressFixture(hit, e, point, settings.canEdit);
      return;
    }

    if (room?.active && room.claim(point, roomInput)) {
      this.#mode = { kind: 'room' };
      return;
    }

    const lasso = e.shift || settings.tool === 'box';
    if (lasso) {
      this.#mode = {
        kind: 'lasso',
        start: point,
        current: point,
        additive: e.ctrl,
        base: this.#host.selection(),
      };
      return;
    }
    this.#mode = {
      kind: 'pan',
      last: point,
      moved: false,
      start: point,
      clearOnClick: !e.ctrl,
    };
  }

  #pressFixture(id: string, e: PointerInput, _point: Vec2, canEdit: boolean): void {
    const selection = this.#host.selection();
    const selected = selection.includes(id);
    let collapseTo: string | null = null;
    if (e.shift || e.ctrl) {
      // Toggle membership; a deselected fixture cannot start a drag.
      const next = selected ? selection.filter((x) => x !== id) : [...selection, id];
      this.#host.select(next);
      if (selected) {
        this.#mode = { kind: 'idle' };
        return;
      }
    } else if (!selected) {
      this.#host.select([id]);
    } else if (selection.length > 1) {
      collapseTo = id;
    }
    if (!canEdit) {
      this.#mode = { kind: 'idle' };
      return;
    }
    const current = new Set(this.#host.selection());
    const origin = this.effectiveItems()
      .filter((item) => current.has(item.id))
      .map((item) => ({ id: item.id, x: item.x, y: item.y }));
    this.#mode = {
      kind: 'drag',
      start: { x: e.x, y: e.y },
      anchor: id,
      origin,
      moved: false,
      collapseTo,
    };
  }

  pointerMove(e: Pick<PointerInput, 'id' | 'x' | 'y' | 'alt' | 'shift' | 'pointerType'>): void {
    const previous = this.#pointers.get(e.id);
    const point = { x: e.x, y: e.y };
    if (!previous) {
      this.#updateHover(point, e.pointerType === 'touch');
      this.#host.room?.()?.hoverAt(point, e.pointerType === 'touch');
      return;
    }
    this.#pointers.set(e.id, point);
    const mode = this.#mode;
    const threshold = e.pointerType === 'touch' ? TOUCH_THRESHOLD_PX : DRAG_THRESHOLD_PX;

    switch (mode.kind) {
      case 'room': {
        this.#host.room?.()?.move(point, {
          x: e.x,
          y: e.y,
          shift: e.shift,
          ctrl: false,
          alt: e.alt,
          touch: e.pointerType === 'touch',
        });
        return;
      }
      case 'pinch': {
        const [a, b] = [...this.#pointers.values()] as [Vec2, Vec2];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const dist = Math.max(distance(a, b), 1);
        let view = panBy(this.view, mid.x - mode.lastMid.x, mid.y - mode.lastMid.y);
        view = zoomAt(view, mid, dist / mode.lastDist);
        this.view = view;
        this.viewAdjusted = true;
        this.#mode = { kind: 'pinch', lastMid: mid, lastDist: dist };
        this.#host.changed();
        return;
      }
      case 'pan': {
        if (!mode.moved && distance(point, mode.start) < threshold) return;
        this.view = panBy(this.view, point.x - mode.last.x, point.y - mode.last.y);
        this.viewAdjusted = true;
        this.#mode = { ...mode, last: point, moved: true };
        this.#host.changed();
        return;
      }
      case 'lasso': {
        this.#mode = { ...mode, current: point };
        this.lasso = rectFromCorners(mode.start, point);
        this.#host.changed();
        return;
      }
      case 'drag': {
        if (!mode.moved && distance(point, mode.start) < threshold) return;
        const settings = this.#host.settings();
        const delta = {
          x: (point.x - mode.start.x) / this.view.scale,
          y: -(point.y - mode.start.y) / this.view.scale,
        };
        const positions = dragPositions(mode.origin, delta, {
          grid: settings.gridM,
          snap: settings.snap && !e.alt,
          anchorId: mode.anchor,
        });
        this.#mode = { ...mode, moved: true };
        this.#applyPositions(positions, false);
        return;
      }
      case 'rotate': {
        const item = this.effectiveItems().find((i) => i.id === mode.id);
        if (!item) return;
        const c = worldToScreen(this.view, item);
        const v = { x: point.x - c.x, y: -(point.y - c.y) };
        if (Math.hypot(v.x, v.y) < 4) return;
        let yaw = yawFromVector(v);
        if (e.shift) yaw = normalizeDeg(Math.round(yaw / ROTATE_STEP_DEG) * ROTATE_STEP_DEG);
        yaw = Math.round(yaw * 10) / 10;
        this.#mode = { ...mode, moved: true };
        this.overlay.set(item.id, { x: item.x, y: item.y, yaw });
        this.#host.sender.push([{ id: item.id, rotation: { z: yaw } }]);
        this.#host.changed();
        return;
      }
      default:
        return;
    }
  }

  #updateHover(point: Vec2, touch: boolean): void {
    const hit = hitTest(this.#hitItems(touch), point);
    if (hit !== this.hover) {
      this.hover = hit;
      this.#host.changed();
    }
  }

  async pointerUp(
    e: Pick<PointerInput, 'id' | 'x' | 'y'> & Partial<Pick<PointerInput, 'shift' | 'ctrl' | 'alt'>>,
  ): Promise<void> {
    this.#pointers.delete(e.id);
    const mode = this.#mode;
    if (mode.kind === 'pinch') {
      if (this.#pointers.size < 2) this.#mode = { kind: 'idle' };
      return;
    }
    this.#mode = { kind: 'idle' };
    switch (mode.kind) {
      case 'room': {
        await this.#host.room?.()?.up(
          { x: e.x, y: e.y },
          {
            x: e.x,
            y: e.y,
            shift: e.shift ?? false,
            ctrl: e.ctrl ?? false,
            alt: e.alt ?? false,
            touch: false,
          },
        );
        return;
      }
      case 'pan': {
        this.panned = mode.moved;
        if (!mode.moved) {
          const point = { x: e.x, y: e.y };
          if (this.#host.calibrating?.()) this.#host.pick?.(screenToWorld(this.view, point));
          else if (mode.clearOnClick && this.#host.selection().length > 0) this.#host.select([]);
        }
        return;
      }
      case 'lasso': {
        const rect = rectFromCorners(mode.start, { x: e.x, y: e.y });
        this.lasso = null;
        const enclosed = lassoSelect(this.#hitItems(false), rect);
        const moved = rect.maxX - rect.minX > 2 || rect.maxY - rect.minY > 2;
        if (moved) this.#host.select(applyLasso(mode.base, enclosed, mode.additive));
        else if (!mode.additive) this.#host.select([]);
        this.#host.changed();
        return;
      }
      case 'drag': {
        if (!mode.moved) {
          if (mode.collapseTo) this.#host.select([mode.collapseTo]);
          return;
        }
        await this.#commit(mode.origin.map((o) => o.id));
        return;
      }
      case 'rotate': {
        if (mode.moved) await this.#commit([mode.id]);
        return;
      }
      default:
        return;
    }
  }

  /** The gesture was interrupted (second finger, Escape): keep what was already sent. */
  #cancelGesture(sendFinal: boolean): void {
    const mode = this.#mode;
    this.lasso = null;
    if (mode.kind === 'room') this.#host.room?.()?.cancelGesture();
    if ((mode.kind === 'drag' && mode.moved) || (mode.kind === 'rotate' && mode.moved)) {
      if (sendFinal)
        void this.#commit(mode.kind === 'drag' ? mode.origin.map((o) => o.id) : [mode.id]);
    }
    this.#mode = { kind: 'idle' };
  }

  pointerCancel(id: number): void {
    this.#pointers.delete(id);
    this.#cancelGesture(true);
  }

  // ---- committing edits -----------------------------------------------------------------

  /** Show positions optimistically and queue them for sending. */
  #applyPositions(points: readonly PlanPoint[], flushNow: boolean): void {
    const items = new Map(this.#host.items().map((i) => [i.id, i]));
    const moves: MoveEntry[] = [];
    for (const p of points) {
      const base = this.overlay.get(p.id) ?? items.get(p.id);
      this.overlay.set(p.id, { x: p.x, y: p.y, yaw: base?.yaw ?? 0 });
      moves.push({ id: p.id, position: { x: p.x, y: p.y } });
    }
    this.#host.sender.push(moves);
    this.#host.changed();
    if (flushNow) void this.#commit(points.map((p) => p.id));
  }

  /** Send the final state of `ids` and let their overlays settle. */
  async #commit(ids: readonly string[]): Promise<void> {
    // The final state is always sent, so a drop whose throttled updates were skipped still
    // lands. The server ignores a move that changes nothing (no undo entry, no event).
    const base = new Map(this.#host.items().map((i) => [i.id, i]));
    const moves: MoveEntry[] = [];
    for (const id of ids) {
      const o = this.overlay.get(id);
      if (!o) continue;
      const entry: MoveEntry = { id, position: { x: o.x, y: o.y } };
      const b = base.get(id);
      if (!b || Math.abs(b.yaw - o.yaw) > 1e-6) entry.rotation = { z: o.yaw };
      moves.push(entry);
    }
    if (moves.length > 0) this.#host.sender.push(moves);
    this.#armSettle();
    await this.#host.sender.flush();
  }

  #armSettle(): void {
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => {
      this.overlay.clear();
      this.#host.changed();
    }, SETTLE_MS);
  }

  /** Drop overlay entries the server has caught up with. Call when the server data changed. */
  reconcile(): void {
    if (this.overlay.size === 0) return;
    const items = new Map(this.#host.items().map((i) => [i.id, i]));
    const dragging = this.#mode.kind === 'drag' || this.#mode.kind === 'rotate';
    for (const [id, o] of [...this.overlay]) {
      const item = items.get(id);
      if (!item) {
        this.overlay.delete(id);
        continue;
      }
      const same =
        Math.abs(item.x - o.x) < 1e-4 &&
        Math.abs(item.y - o.y) < 1e-4 &&
        Math.abs(item.yaw - o.yaw) < 1e-3;
      if (same && !dragging) this.overlay.delete(id);
    }
    if (this.overlay.size === 0) clearTimeout(this.#settleTimer);
  }

  /** Move fixtures to explicit positions (toolbar actions, dropping from the drawer). */
  commitPositions(points: readonly PlanPoint[]): Promise<void> {
    if (points.length === 0) return Promise.resolve();
    this.#applyPositions(points, false);
    return this.#commit(points.map((p) => p.id));
  }

  // ---- keyboard -------------------------------------------------------------------------

  /** Returns true when the key was used (the caller then prevents the default action). */
  key(e: { key: string; shift: boolean; ctrl: boolean }): boolean {
    const settings = this.#host.settings();
    const selection = this.#host.selection();
    const key = e.key;

    const room = this.#host.room?.() ?? null;
    if (room?.active && room.key(e)) return true;

    if (e.ctrl && key.toLowerCase() === 'a') {
      this.#host.select(this.#host.items().map((i) => i.id));
      return true;
    }
    if (key === 'Escape') {
      if (this.#mode.kind === 'idle') this.#host.select([]);
      else this.#cancelGesture(false);
      this.#host.changed();
      return true;
    }
    if (!settings.canEdit || selection.length === 0) return false;

    const arrows: Record<string, Vec2> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: 1 },
      ArrowDown: { x: 0, y: -1 },
    };
    const dir = arrows[key];
    if (dir) {
      const step = e.shift ? FINE_NUDGE_M : settings.gridM > 0 ? settings.gridM : FINE_NUDGE_M;
      const chosen = new Set(selection);
      const items = this.effectiveItems()
        .filter((i) => chosen.has(i.id))
        .map((i) => ({ id: i.id, x: i.x, y: i.y }));
      void this.commitPositions(nudge(items, dir.x * step, dir.y * step));
      return true;
    }
    if (key === 'r' || key === 'R') {
      const delta = e.shift ? -ROTATE_STEP_DEG : ROTATE_STEP_DEG;
      const chosen = new Set(selection);
      const rotated = this.effectiveItems().filter((i) => chosen.has(i.id));
      for (const item of rotated) {
        this.overlay.set(item.id, { x: item.x, y: item.y, yaw: rotateYaw(item.yaw, delta) });
      }
      this.#host.sender.push(
        rotated.map((i) => ({ id: i.id, rotation: { z: rotateYaw(i.yaw, delta) } })),
      );
      this.#host.changed();
      void this.#commit(rotated.map((i) => i.id));
      return true;
    }
    return false;
  }

  /** Snap a world point to the grid when snapping is on. */
  snapped(point: Vec2, bypass = false): Vec2 {
    const { gridM, snap } = this.#host.settings();
    return snap && !bypass ? { x: snapValue(point.x, gridM), y: snapValue(point.y, gridM) } : point;
  }
}
