import { ROOM_OBJECT_DEFAULTS, normalizeRoomObject } from '@beacon/core';
import type { RoomObject, RoomObjectInput, RoomObjectType } from '@beacon/core';
import { distance, screenToWorld, worldToScreen } from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';
import { rectFromCorners } from './hit-test.js';
import { roomClipboard } from '../../state/room-clipboard.js';
import { roomObjectsBounds } from './framing.js';
import {
  hitTopmost,
  isLine,
  labelWidth,
  moveVertex,
  nextName,
  objectsInRect,
  polylineFromPoints,
  reorder,
  resizeHandlesFor,
  resizeObject,
  rotateHandlePoint,
  rotatePoint,
  rotationToward,
  shapeFromDrag,
  snapPoint,
  handlePoint,
  vertexPoints,
  wrapDeg,
} from './room-geometry.js';
import type { DrawnShape, ResizeHandle } from './room-geometry.js';
import type { RoomDraft } from './room-render.js';

/** The room tool: select and edit, or draw/place one type of object. */
export type RoomTool = 'select' | RoomObjectType;

export interface RoomMove {
  id: string;
  x?: number;
  y?: number;
  rotationDeg?: number;
}

export type RoomUpdate = { id: string } & Partial<
  Omit<RoomObject, 'id' | 'type' | 'color' | 'elevationM'>
> & { color?: string | null; elevationM?: number | null };

/** What the editor asks the app to do; each runs the matching `room.*` command. */
export interface RoomCommands {
  create(inputs: RoomObjectInput[]): Promise<RoomObject[]>;
  move(moves: RoomMove[]): Promise<void>;
  update(updates: RoomUpdate[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

export interface RoomHost {
  /** The objects as the server knows them, in drawing order. */
  objects(): readonly RoomObject[];
  selection(): readonly string[];
  select(ids: string[]): void;
  settings(): {
    /** Room edit mode is on. */
    active: boolean;
    tool: RoomTool;
    gridM: number;
    snap: boolean;
    /** The pointer tool is Pan: dragging empty space pans instead of box-selecting objects. */
    panTool: boolean;
  };
  view(): View;
  /**
   * The fixtures on the plan, for edits that span both kinds (Edit layout): a box select picks
   * fixtures as well, and selecting an object on its own clears the fixture selection.
   */
  fixtures?: {
    selection(): readonly string[];
    select(ids: string[]): void;
    /** Ids of the fixtures whose centre lies in a rectangle of screen pixels. */
    inRect(rect: Rect): string[];
  };
  /**
   * The group icons on the plan (Edit layout): a box select takes the icons it touches, and
   * selecting an object on its own clears the icon selection.
   */
  icons?: {
    selection(): readonly string[];
    select(ids: string[]): void;
    /** Ids of the icons that touch a rectangle of screen pixels. */
    inRect(rect: Rect): string[];
  };
  /** Something visible changed: schedule a redraw. */
  changed(): void;
  commands: RoomCommands;
  /** A placement finished. `keep` is true when Shift was held (stay in the tool). */
  placed(created: readonly RoomObject[], keep: boolean): void;
  /** Leave the current placement tool. */
  leaveTool(): void;
  error(error: unknown): void;
  /** The translated base of a default name ("Person"). */
  baseName(type: RoomObjectType): string;
  /** Something the user should hear about: objects were copied or pasted. */
  notify?(event: { kind: 'copied' | 'pasted'; count: number }): void;
}

export interface RoomPointerInput {
  /** Screen position inside the canvas, CSS pixels. */
  x: number;
  y: number;
  shift: boolean;
  ctrl: boolean;
  alt: boolean;
  touch: boolean;
}

type Gesture =
  | { kind: 'none' }
  | { kind: 'draw'; type: RoomObjectType; start: Vec2; moved: boolean; keep: boolean }
  | {
      kind: 'move';
      start: Vec2;
      anchor: string;
      origin: Map<string, RoomObject>;
      moved: boolean;
      collapseTo: string | null;
    }
  /** The selected objects ride along while the controller drags fixtures. */
  | { kind: 'follow'; origin: Map<string, RoomObject>; moved: boolean }
  | { kind: 'resize'; origin: RoomObject; handle: ResizeHandle; moved: boolean }
  | { kind: 'vertex'; origin: RoomObject; index: number; moved: boolean }
  | { kind: 'rotate'; origin: RoomObject; moved: boolean }
  | {
      kind: 'lasso';
      start: Vec2;
      additive: boolean;
      base: readonly string[];
      /** The fixtures selected when the box started (kept when the box adds). */
      baseFixtures: readonly string[];
      /** The icons selected when the box started (kept when the box adds). */
      baseIcons?: readonly string[];
      /** A click (no drag) selects this object instead of clearing the selection. */
      pick?: string;
    };

const DRAG_THRESHOLD_PX = 4;
const HIT_PX = 8;
const TOUCH_HIT_PX = 16;
const HANDLE_PX = 9;
const ROTATE_STEP_DEG = 15;
const FINE_NUDGE_M = 0.1;
const DOUBLE_CLICK_MS = 380;
/** How long an edited object outlives the last send waiting for the server's echo. */
const SETTLE_MS = 2500;
const DRAFT_ID = '00000000-0000-4000-8000-000000000000';

/**
 * The editing logic of room objects on the plan, free of React and the DOM (the counterpart of
 * the fixture logic in `PlanController`): placing and drawing, selecting, moving, resizing,
 * rotating, nudging, duplicating, ordering. Edits show at once through `overlay` and are sent as
 * one `room.*` command when the gesture ends (so each gesture is one undo step); the overlay
 * yields to the server's values once they match.
 */
export class RoomEditor {
  /** Optimistic objects by id, replacing the server's while a gesture or its echo is pending. */
  readonly overlay = new Map<string, RoomObject>();
  hover: string | null = null;
  draft: RoomDraft | null = null;
  /** Clicked vertices of the polyline being drawn (world). */
  pending: Vec2[] = [];
  pointer: Vec2 | null = null;
  /** Rubber band in screen pixels while box selecting. */
  lasso: Rect | null = null;
  /**
   * How far (meters) the object being dragged is from where it was picked up, snapped. The
   * controller moves any selected fixtures by the same amount, so both kinds move as one.
   */
  delta: Vec2 | null = null;
  #gesture: Gesture = { kind: 'none' };
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  #lastClick = { at: 0, x: 0, y: 0 };
  readonly #host: RoomHost;

  constructor(host: RoomHost) {
    this.#host = host;
  }

  dispose(): void {
    clearTimeout(this.#settleTimer);
  }

  get active(): boolean {
    return this.#host.settings().active;
  }

  /** An object is being dragged (a press on a selected or unselected object). */
  get moving(): boolean {
    return this.#gesture.kind === 'move';
  }

  get busy(): boolean {
    return this.#gesture.kind !== 'none';
  }

  /** How many objects are selected. */
  get selectedCount(): number {
    return this.#host.selection().length;
  }

  /** Clear the object selection (a fixture was selected on its own). */
  deselect(): void {
    if (this.#host.selection().length > 0) this.#host.select([]);
  }

  /** Select every object. */
  selectAll(): void {
    this.#host.select(this.effectiveObjects().map((o) => o.id));
  }

  /**
   * Start moving the selected, unlocked objects together with fixtures the controller drags.
   * Returns false when nothing would move.
   */
  startFollow(): boolean {
    if (!this.active) return false;
    const chosen = new Set(this.#host.selection());
    const origin = new Map(
      this.effectiveObjects()
        .filter((o) => chosen.has(o.id) && !o.locked)
        .map((o) => [o.id, o]),
    );
    if (origin.size === 0) return false;
    this.#gesture = { kind: 'follow', origin, moved: false };
    return true;
  }

  /** The dragged fixtures moved by (`dx`, `dy`) meters: the followers move the same way. */
  follow(dx: number, dy: number): void {
    const g = this.#gesture;
    if (g.kind !== 'follow') return;
    this.#gesture = { ...g, moved: true };
    for (const o of g.origin.values()) this.#set({ ...o, x: o.x + dx, y: o.y + dy });
    this.#host.changed();
  }

  /** The fixture drag ended: send where the followers ended up (one `room.move`). */
  async endFollow(): Promise<void> {
    const g = this.#gesture;
    if (g.kind !== 'follow') return;
    this.#gesture = { kind: 'none' };
    if (!g.moved) return;
    const moves: RoomMove[] = [];
    for (const o of g.origin.values()) {
      const now = this.overlay.get(o.id);
      if (now) moves.push({ id: o.id, x: round(now.x), y: round(now.y) });
    }
    await this.#send(
      moves.map((m) => m.id),
      () => this.#host.commands.move(moves),
    );
  }

  /** The objects at their effective state (overlay over server), in drawing order. */
  effectiveObjects(): RoomObject[] {
    const objects = this.#host.objects().map((o) => this.overlay.get(o.id) ?? o);
    // A drag that reorders is sent as an update; keep the order stable while it is pending.
    return objects.sort((a, b) => a.order - b.order);
  }

  /** The cursor the plan should show over the room tools, or `null` to leave it alone. */
  cursor(): string | null {
    const { active, tool } = this.#host.settings();
    if (!active) return null;
    const g = this.#gesture;
    if (g.kind === 'move') return 'move';
    if (g.kind === 'rotate') return 'grabbing';
    if (tool !== 'select') return 'crosshair';
    return this.hover ? 'move' : null;
  }

  // ---- helpers ------------------------------------------------------------------------------

  #world(p: Vec2): Vec2 {
    return screenToWorld(this.#host.view(), p);
  }

  #snapped(p: Vec2, bypass: boolean): Vec2 {
    const { gridM, snap } = this.#host.settings();
    return snap && !bypass ? snapPoint(p, gridM) : p;
  }

  #hitHalfM(touch: boolean): number {
    return (touch ? TOUCH_HIT_PX : HIT_PX) / this.#host.view().scale;
  }

  #selected(): RoomObject[] {
    const chosen = new Set(this.#host.selection());
    return this.effectiveObjects().filter((o) => chosen.has(o.id));
  }

  #set(object: RoomObject): void {
    this.overlay.set(object.id, normalizeRoomObject(object));
  }

  // ---- pointer ------------------------------------------------------------------------------

  /**
   * First look at a press, before the fixtures: a placement or drawing tool takes it, and so do
   * the handles of the selected object. Returns true when the editor took the gesture.
   */
  capture(p: Vec2, e: RoomPointerInput): boolean {
    const { active, tool } = this.#host.settings();
    if (!active) return false;
    if (tool !== 'select') {
      this.#startDraw(tool, p, e);
      return true;
    }
    const selected = this.#selected();
    const only = selected.length === 1 ? (selected[0] as RoomObject) : undefined;
    // Handles are for a lone object: with a fixture selected as well they stay away.
    const others =
      (this.#host.fixtures?.selection().length ?? 0) + (this.#host.icons?.selection().length ?? 0);
    if (!only || only.locked || others > 0) return false;
    const view = this.#host.view();
    const slop = e.touch ? 16 : HANDLE_PX + 2;
    // The rotation handle first: it sits outside the object.
    const knob = worldToScreen(view, rotateHandlePoint(only, view.scale));
    if (distance(knob, p) <= slop) {
      this.#gesture = { kind: 'rotate', origin: only, moved: false };
      return true;
    }
    if (isLine(only.type)) {
      const verts = vertexPoints(only).map((v) => worldToScreen(view, v));
      const index = verts.findIndex((v) => distance(v, p) <= slop);
      if (index >= 0) {
        this.#gesture = { kind: 'vertex', origin: only, index, moved: false };
        return true;
      }
      return false;
    }
    for (const handle of resizeHandlesFor(only)) {
      if (distance(worldToScreen(view, handlePoint(only, handle)), p) <= slop) {
        this.#gesture = { kind: 'resize', origin: only, handle, moved: false };
        return true;
      }
    }
    return false;
  }

  /**
   * The press found no fixture. In room edit mode with the select tool an object under the
   * pointer is selected (and dragged); empty space starts a box select of objects (or is left
   * to the plan to pan, with the Pan tool). Returns true when the editor took the gesture.
   */
  claim(p: Vec2, e: RoomPointerInput): boolean {
    const { active, tool, panTool } = this.#host.settings();
    if (!active || tool !== 'select') return false;
    const hit = hitTopmost(this.effectiveObjects(), this.#world(p), this.#hitHalfM(e.touch));
    if (!hit) {
      if (panTool && !e.shift) return false;
      this.#gesture = {
        kind: 'lasso',
        start: p,
        additive: e.ctrl || e.shift,
        base: this.#host.selection(),
        baseFixtures: this.#host.fixtures?.selection() ?? [],
        baseIcons: this.#host.icons?.selection() ?? [],
      };
      return true;
    }
    const selection = this.#host.selection();
    const selected = selection.includes(hit.id);
    // A stage deck is the floor under everything: pressing on an unselected one and dragging
    // box-selects what is on it; a click selects the deck, and then a drag moves it.
    if (hit.type === 'stage' && !selected && !e.shift && !e.ctrl) {
      this.#gesture = {
        kind: 'lasso',
        start: p,
        additive: false,
        base: selection,
        baseFixtures: [],
        pick: hit.id,
      };
      return true;
    }
    let collapseTo: string | null = null;
    if (e.shift || e.ctrl) {
      const next = selected ? selection.filter((id) => id !== hit.id) : [...selection, hit.id];
      this.#host.select(next);
      if (selected) {
        this.#gesture = { kind: 'none' };
        return true;
      }
    } else if (!selected) {
      this.#host.select([hit.id]);
      this.#host.fixtures?.select([]);
      this.#host.icons?.select([]);
    } else if (
      selection.length +
        (this.#host.fixtures?.selection().length ?? 0) +
        (this.#host.icons?.selection().length ?? 0) >
      1
    ) {
      collapseTo = hit.id;
    }
    const chosen = new Set(this.#host.selection());
    const origin = new Map(
      this.effectiveObjects()
        .filter((o) => chosen.has(o.id) && !o.locked)
        .map((o) => [o.id, o]),
    );
    this.delta = null;
    this.#gesture =
      origin.size === 0
        ? { kind: 'none' }
        : { kind: 'move', start: p, anchor: hit.id, origin, moved: false, collapseTo };
    return true;
  }

  #startDraw(type: RoomObjectType, p: Vec2, e: RoomPointerInput): void {
    const start = this.#snapped(this.#world(p), e.alt);
    this.#gesture = { kind: 'draw', type, start, moved: false, keep: e.shift };
    if (type !== 'polyline') this.#setDraft(type, shapeFromDrag(type, start, start));
    this.#host.changed();
  }

  move(p: Vec2, e: RoomPointerInput): void {
    const g = this.#gesture;
    const world = this.#world(p);
    this.pointer = this.#snapped(world, e.alt);
    switch (g.kind) {
      case 'draw': {
        if (g.type === 'polyline') {
          this.#host.changed();
          return;
        }
        const end = this.#snapped(world, e.alt);
        const moved =
          g.moved ||
          distance(
            worldToScreen(this.#host.view(), end),
            worldToScreen(this.#host.view(), g.start),
          ) > 2;
        this.#gesture = { ...g, moved };
        this.#setDraft(g.type, shapeFromDrag(g.type, g.start, end));
        return;
      }
      case 'move': {
        const view = this.#host.view();
        if (!g.moved && distance(p, g.start) < (e.touch ? 8 : DRAG_THRESHOLD_PX)) return;
        const anchor = g.origin.get(g.anchor) ?? [...g.origin.values()][0];
        if (!anchor) return;
        let dx = (p.x - g.start.x) / view.scale;
        let dy = -(p.y - g.start.y) / view.scale;
        const snapped = this.#snapped({ x: anchor.x + dx, y: anchor.y + dy }, e.alt);
        dx = snapped.x - anchor.x;
        dy = snapped.y - anchor.y;
        this.#gesture = { ...g, moved: true };
        this.delta = { x: dx, y: dy };
        for (const o of g.origin.values()) this.#set({ ...o, x: o.x + dx, y: o.y + dy });
        this.#host.changed();
        return;
      }
      case 'resize': {
        this.#gesture = { ...g, moved: true };
        this.#set(resizeObject(g.origin, g.handle, this.#snapped(world, e.alt)));
        this.#host.changed();
        return;
      }
      case 'vertex': {
        this.#gesture = { ...g, moved: true };
        this.#set(moveVertex(g.origin, g.index, this.#snapped(world, e.alt)));
        this.#host.changed();
        return;
      }
      case 'rotate': {
        this.#gesture = { ...g, moved: true };
        const rotationDeg = rotationToward(g.origin, world, e.shift ? ROTATE_STEP_DEG : 0);
        this.#set({ ...g.origin, rotationDeg: Math.round(rotationDeg * 10) / 10 });
        this.#host.changed();
        return;
      }
      case 'lasso': {
        this.lasso = rectFromCorners(g.start, p);
        this.#host.changed();
        return;
      }
      default:
        this.#updateHover(p, e.touch);
    }
  }

  /** The id of the topmost object at a screen point, for the context menu. */
  objectAt(p: Vec2, touch: boolean): string | null {
    return hitTopmost(this.effectiveObjects(), this.#world(p), this.#hitHalfM(touch))?.id ?? null;
  }

  /** The pointer moved with no button down. */
  hoverAt(p: Vec2, touch: boolean): void {
    const { active, tool } = this.#host.settings();
    if (!active) {
      if (this.hover !== null) {
        this.hover = null;
        this.#host.changed();
      }
      return;
    }
    const world = this.#world(p);
    this.pointer = this.#snapped(world, false);
    if (tool !== 'select') {
      // A ghost of the icon follows the pointer.
      this.hover = null;
      if (this.pending.length > 0) this.#host.changed();
      else if (!ROOM_OBJECT_DEFAULTS[tool].drawn) {
        this.#setDraft(tool, shapeFromDrag(tool, this.pointer, this.pointer));
      } else if (this.draft) {
        this.draft = null;
        this.#host.changed();
      }
      return;
    }
    this.#updateHover(p, touch);
  }

  #updateHover(p: Vec2, touch: boolean): void {
    const hit = hitTopmost(this.effectiveObjects(), this.#world(p), this.#hitHalfM(touch));
    const id = hit?.id ?? null;
    if (id !== this.hover) {
      this.hover = id;
      this.#host.changed();
    }
  }

  /** Leaving the canvas: drop the placement ghost and the hover. */
  leave(): void {
    const had = this.hover !== null || (this.draft !== null && this.#gesture.kind === 'none');
    this.hover = null;
    if (this.#gesture.kind === 'none' && this.pending.length === 0) this.draft = null;
    this.pointer = null;
    if (had) this.#host.changed();
  }

  #setDraft(type: RoomObjectType, shape: DrawnShape): void {
    this.draft = { type, object: this.#build(type, shape, DRAFT_ID) };
    this.#host.changed();
  }

  async up(p: Vec2, e: RoomPointerInput): Promise<void> {
    const g = this.#gesture;
    if (g.kind === 'lasso') {
      this.#gesture = { kind: 'none' };
      const rect = rectFromCorners(g.start, p);
      this.lasso = null;
      const moved = rect.maxX - rect.minX > 2 || rect.maxY - rect.minY > 2;
      if (moved) {
        const view = this.#host.view();
        const a = screenToWorld(view, { x: rect.minX, y: rect.maxY });
        const b = screenToWorld(view, { x: rect.maxX, y: rect.minY });
        const inside = objectsInRect(this.effectiveObjects(), {
          minX: a.x,
          maxX: b.x,
          minY: a.y,
          maxY: b.y,
        });
        const next = g.additive ? [...new Set([...g.base, ...inside])] : inside;
        this.#host.select(next);
        // Fixtures inside the box are selected too.
        const fixtures = this.#host.fixtures;
        if (fixtures) {
          const enclosed = fixtures.inRect(rect);
          fixtures.select(g.additive ? [...new Set([...g.baseFixtures, ...enclosed])] : enclosed);
        }
        // So are the group icons the box touches.
        const icons = this.#host.icons;
        if (icons) {
          const touched = icons.inRect(rect);
          icons.select(g.additive ? [...new Set([...(g.baseIcons ?? []), ...touched])] : touched);
        }
      } else if (g.pick) {
        this.#host.select([g.pick]);
        this.#host.fixtures?.select([]);
        this.#host.icons?.select([]);
      } else if (!g.additive) {
        this.#host.select([]);
        this.#host.fixtures?.select([]);
        this.#host.icons?.select([]);
      }
      this.#host.changed();
      return;
    }
    this.#gesture = { kind: 'none' };
    switch (g.kind) {
      case 'draw':
        await this.#finishDraw(g, p, e);
        return;
      case 'move': {
        if (!g.moved) {
          if (g.collapseTo) {
            this.#host.select([g.collapseTo]);
            this.#host.fixtures?.select([]);
          }
          return;
        }
        const moves: RoomMove[] = [];
        for (const o of g.origin.values()) {
          const now = this.overlay.get(o.id);
          if (now) moves.push({ id: o.id, x: round(now.x), y: round(now.y) });
        }
        await this.#send(
          moves.map((m) => m.id),
          () => this.#host.commands.move(moves),
        );
        return;
      }
      case 'resize': {
        const now = this.overlay.get(g.origin.id);
        if (!g.moved || !now) return;
        await this.#send([now.id], () =>
          this.#host.commands.update([
            {
              id: now.id,
              x: round(now.x),
              y: round(now.y),
              widthM: round(now.widthM),
              depthM: round(now.depthM),
              ...(now.type === 'chair-row' && now.count !== undefined ? { count: now.count } : {}),
            },
          ]),
        );
        return;
      }
      case 'vertex': {
        const now = this.overlay.get(g.origin.id);
        if (!g.moved || !now?.points) return;
        await this.#send([now.id], () =>
          this.#host.commands.update([
            {
              id: now.id,
              x: round(now.x),
              y: round(now.y),
              rotationDeg: 0,
              points: now.points?.map((pt) => ({ x: round(pt.x), y: round(pt.y) })) ?? [],
            },
          ]),
        );
        return;
      }
      case 'rotate': {
        const now = this.overlay.get(g.origin.id);
        if (!g.moved || !now) return;
        await this.#send([now.id], () =>
          this.#host.commands.move([{ id: now.id, rotationDeg: now.rotationDeg }]),
        );
        return;
      }
      default:
        return;
    }
  }

  cancelGesture(): void {
    const g = this.#gesture;
    this.#gesture = { kind: 'none' };
    this.lasso = null;
    if (g.kind === 'draw') this.draft = null;
    // An interrupted edit is dropped; nothing was sent yet.
    if (g.kind === 'move' || g.kind === 'follow') {
      for (const id of g.origin.keys()) this.overlay.delete(id);
    }
    if (g.kind === 'resize' || g.kind === 'vertex' || g.kind === 'rotate') {
      this.overlay.delete(g.origin.id);
    }
    this.#host.changed();
  }

  // ---- drawing -----------------------------------------------------------------------------

  async #finishDraw(
    g: Extract<Gesture, { kind: 'draw' }>,
    p: Vec2,
    e: RoomPointerInput,
  ): Promise<void> {
    const end = this.#snapped(this.#world(p), e.alt);
    if (g.type === 'polyline') {
      const now = Date.now();
      const double =
        now - this.#lastClick.at < DOUBLE_CLICK_MS &&
        distance({ x: p.x, y: p.y }, { x: this.#lastClick.x, y: this.#lastClick.y }) < 6;
      this.#lastClick = { at: now, x: p.x, y: p.y };
      const last = this.pending[this.pending.length - 1];
      if (!last || distance(last, end) > 1e-6) this.pending.push(end);
      if (double) {
        // A double click adds its second click as the same point: drop the duplicate.
        await this.finishPolyline(g.keep);
      } else this.#host.changed();
      return;
    }
    const shape = shapeFromDrag(g.type, g.start, end);
    this.draft = null;
    await this.#place(g.type, shape, e.shift || g.keep);
  }

  /** Create the polyline clicked out so far (needs two points). */
  async finishPolyline(keep = false): Promise<void> {
    const points = this.pending;
    this.pending = [];
    this.draft = null;
    this.#gesture = { kind: 'none' };
    if (points.length < 2) {
      this.#host.changed();
      return;
    }
    await this.#place('polyline', polylineFromPoints(points), keep);
  }

  /** Drop a polyline in progress. */
  cancelPolyline(): void {
    this.pending = [];
    this.draft = null;
    this.#host.changed();
  }

  #build(type: RoomObjectType, shape: DrawnShape, id: string, name = ''): RoomObject {
    const d = ROOM_OBJECT_DEFAULTS[type];
    return normalizeRoomObject({
      id,
      type,
      name,
      x: shape.x,
      y: shape.y,
      widthM: shape.widthM,
      depthM: shape.depthM,
      heightM: d.heightM,
      rotationDeg: shape.rotationDeg,
      locked: false,
      order: 0,
      ...(d.elevationM !== undefined ? { elevationM: d.elevationM } : {}),
      ...(shape.points ? { points: shape.points } : {}),
      ...(shape.count !== undefined ? { count: shape.count } : {}),
      ...(shape.spacingM !== undefined ? { spacingM: shape.spacingM } : {}),
    } as RoomObject);
  }

  /** Create an object of `type` from a drawn shape. */
  async #place(type: RoomObjectType, shape: DrawnShape, keep: boolean): Promise<void> {
    const names = this.#host.objects().map((o) => o.name);
    let name = '';
    if (type === 'person') name = nextName(this.#host.baseName('person'), names);
    else if (type === 'label') name = this.#host.baseName('label');
    const built = this.#build(type, shape, DRAFT_ID, name);
    const input: RoomObjectInput = {
      type,
      name,
      x: round(built.x),
      y: round(built.y),
      widthM: round(type === 'label' ? labelWidth(name, built.depthM) : built.widthM),
      depthM: round(built.depthM),
      heightM: built.heightM,
      rotationDeg: round(built.rotationDeg),
      ...(built.elevationM !== undefined ? { elevationM: built.elevationM } : {}),
      ...(built.points
        ? { points: built.points.map((pt) => ({ x: round(pt.x), y: round(pt.y) })) }
        : {}),
      ...(built.count !== undefined ? { count: built.count } : {}),
      ...(built.spacingM !== undefined ? { spacingM: built.spacingM } : {}),
    };
    try {
      const created = await this.#host.commands.create([input]);
      this.#host.select(created.map((o) => o.id));
      this.#host.placed(created, keep);
    } catch (error) {
      this.#host.error(error);
    }
    this.#host.changed();
  }

  // ---- sending -----------------------------------------------------------------------------

  async #send(ids: readonly string[], run: () => Promise<void>): Promise<void> {
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => {
      this.overlay.clear();
      this.#host.changed();
    }, SETTLE_MS);
    try {
      await run();
    } catch (error) {
      for (const id of ids) this.overlay.delete(id);
      this.#host.error(error);
    }
    this.#host.changed();
  }

  /** Drop overlay entries the server has caught up with. Call whenever the server data changed. */
  reconcile(): void {
    if (this.overlay.size === 0) return;
    const items = new Map<string, RoomObject>(this.#host.objects().map((o) => [o.id, o]));
    const dragging = this.#gesture.kind !== 'none';
    for (const [id, mine] of [...this.overlay]) {
      const server = items.get(id);
      if (!server) {
        this.overlay.delete(id);
        continue;
      }
      if (!dragging && sameShape(server, mine)) this.overlay.delete(id);
    }
    if (this.overlay.size === 0) clearTimeout(this.#settleTimer);
  }

  // ---- keyboard ----------------------------------------------------------------------------

  /** Returns true when the key was used. */
  key(e: { key: string; shift: boolean; ctrl: boolean }): boolean {
    const { active, tool, gridM } = this.#host.settings();
    if (!active) return false;
    const key = e.key;
    if (key === 'Escape') {
      if (this.pending.length > 0) this.cancelPolyline();
      else if (this.#gesture.kind !== 'none') this.cancelGesture();
      else if (tool !== 'select') {
        this.draft = null;
        this.#host.leaveTool();
      } else if (
        this.#host.selection().length > 0 ||
        (this.#host.fixtures?.selection().length ?? 0) > 0
      ) {
        this.#host.select([]);
        this.#host.fixtures?.select([]);
      } else return false;
      this.#host.changed();
      return true;
    }
    if (key === 'Enter' && this.pending.length > 0) {
      void this.finishPolyline();
      return true;
    }
    if (e.ctrl && key.toLowerCase() === 'a') {
      this.selectAll();
      return true;
    }
    // Copy and paste of room objects (Edit layout only: outside it the keys are not ours). With
    // only fixtures selected the keys are left to the fixture copy and paste.
    const selected = this.#selected();
    if (e.ctrl && key.toLowerCase() === 'v') {
      if (!roomClipboard.get()) return false;
      if (selected.length === 0 && (this.#host.fixtures?.selection().length ?? 0) > 0) return false;
      void this.paste();
      return true;
    }
    if (selected.length === 0) return false;
    if (e.ctrl && key.toLowerCase() === 'c') {
      this.copy(selected.map((o) => o.id));
      return true;
    }
    if (key === 'Delete' || key === 'Backspace') {
      void this.remove(selected.map((o) => o.id));
      return true;
    }
    if (e.ctrl && key.toLowerCase() === 'd') {
      void this.duplicate(selected.map((o) => o.id));
      return true;
    }
    const arrows: Record<string, Vec2> = {
      ArrowLeft: { x: -1, y: 0 },
      ArrowRight: { x: 1, y: 0 },
      ArrowUp: { x: 0, y: 1 },
      ArrowDown: { x: 0, y: -1 },
    };
    const dir = arrows[key];
    if (dir) {
      const step = e.shift ? FINE_NUDGE_M : gridM > 0 ? gridM : FINE_NUDGE_M;
      void this.nudge(selected, dir.x * step, dir.y * step);
      return true;
    }
    if (key === 'r' || key === 'R') {
      void this.rotateSelection(e.shift ? -ROTATE_STEP_DEG : ROTATE_STEP_DEG);
      return true;
    }
    if (key === ']') {
      void this.order(
        selected.map((o) => o.id),
        'forward',
      );
      return true;
    }
    if (key === '[') {
      void this.order(
        selected.map((o) => o.id),
        'backward',
      );
      return true;
    }
    return false;
  }

  // ---- actions (keyboard, context menu and the properties panel) ----------------------------

  async nudge(objects: readonly RoomObject[], dx: number, dy: number): Promise<void> {
    const movable = objects.filter((o) => !o.locked);
    if (movable.length === 0) return;
    for (const o of movable) this.#set({ ...o, x: o.x + dx, y: o.y + dy });
    this.#host.changed();
    const moves = movable.map((o) => ({ id: o.id, x: round(o.x + dx), y: round(o.y + dy) }));
    await this.#send(
      moves.map((m) => m.id),
      () => this.#host.commands.move(moves),
    );
  }

  /** Turn the selection by `deg` (counter-clockwise), about its own centre. */
  async rotateSelection(deg: number): Promise<void> {
    const movable = this.#selected().filter((o) => !o.locked);
    if (movable.length === 0) return;
    const centre =
      movable.length === 1
        ? { x: (movable[0] as RoomObject).x, y: (movable[0] as RoomObject).y }
        : {
            x: movable.reduce((s, o) => s + o.x, 0) / movable.length,
            y: movable.reduce((s, o) => s + o.y, 0) / movable.length,
          };
    const moves: RoomMove[] = movable.map((o) => {
      const at = rotatePoint(o, centre, deg);
      return {
        id: o.id,
        x: round(at.x),
        y: round(at.y),
        rotationDeg: round(wrapDeg(o.rotationDeg + deg)),
      };
    });
    for (const m of moves) {
      const o = movable.find((x) => x.id === m.id) as RoomObject;
      this.#set({ ...o, x: m.x ?? o.x, y: m.y ?? o.y, rotationDeg: m.rotationDeg ?? 0 });
    }
    this.#host.changed();
    await this.#send(
      moves.map((m) => m.id),
      () => this.#host.commands.move(moves),
    );
  }

  async remove(ids: readonly string[]): Promise<void> {
    const doomed = this.effectiveObjects().filter((o) => ids.includes(o.id) && !o.locked);
    if (doomed.length === 0) return;
    try {
      await this.#host.commands.remove(doomed.map((o) => o.id));
      this.#host.select(this.#host.selection().filter((id) => !ids.includes(id)));
    } catch (error) {
      this.#host.error(error);
    }
    this.#host.changed();
  }

  /** One grid step (at least 0.25 m): how far a copy lands from its original. */
  #copyStep(): number {
    const { gridM } = this.#host.settings();
    return gridM > 0 ? Math.max(gridM, 0.25) : 0.5;
  }

  /** The new objects for copies of `source` moved by (`dx`, `dy`); people get the next number. */
  #copies(source: readonly RoomObjectInput[], dx: number, dy: number): RoomObjectInput[] {
    const names = this.#host.objects().map((o) => o.name);
    return source.map((o) => {
      let name = o.name ?? '';
      if (o.type === 'person' && /\d+$/.test(name)) {
        name = nextName(name.replace(/\s*\d+$/, ''), names);
        names.push(name);
      }
      return { ...o, name, x: round(o.x + dx), y: round(o.y + dy) };
    });
  }

  /** Copy objects, offset by one grid step, and select the copies. */
  async duplicate(ids: readonly string[]): Promise<void> {
    const source = this.effectiveObjects().filter((o) => ids.includes(o.id));
    if (source.length === 0) return;
    const step = this.#copyStep();
    const inputs = this.#copies(source.map(withoutId), step, -step);
    try {
      const created = await this.#host.commands.create(inputs);
      this.#host.select(created.map((o) => o.id));
    } catch (error) {
      this.#host.error(error);
    }
    this.#host.changed();
  }

  /** Put the objects on the room clipboard (Ctrl+C). */
  copy(ids: readonly string[]): boolean {
    const source = this.effectiveObjects().filter((o) => ids.includes(o.id));
    if (source.length === 0) return false;
    const box = roomObjectsBounds(source);
    if (!box) return false;
    roomClipboard.set({
      objects: source.map(withoutId),
      origin: { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 },
      lastPaste: null,
    });
    this.#host.notify?.({ kind: 'copied', count: source.length });
    return true;
  }

  /**
   * Paste the clipboard (Ctrl+V) as new, unlocked objects in one undo step, and select them.
   * With the pointer over the plan the copies are centred on it; otherwise they land one grid
   * step down-right of the originals. Pasting again steps further away.
   */
  async paste(): Promise<void> {
    const clip = roomClipboard.get();
    if (!clip) return;
    const step = this.#copyStep();
    // Where the last copy (or the originals) are: a copy never lands on top of them.
    const anchor = clip.lastPaste ?? clip.origin;
    const near = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y) < step / 2;
    const target: Vec2 =
      this.pointer && !near(anchor, this.pointer)
        ? this.pointer
        : { x: anchor.x + step, y: anchor.y - step };
    const inputs = this.#copies(clip.objects, target.x - clip.origin.x, target.y - clip.origin.y);
    try {
      const created = await this.#host.commands.create(inputs);
      roomClipboard.pasted(target);
      this.#host.select(created.map((o) => o.id));
      this.#host.notify?.({ kind: 'pasted', count: created.length });
    } catch (error) {
      this.#host.error(error);
    }
    this.#host.changed();
  }

  async order(ids: readonly string[], where: 'front' | 'back' | 'forward' | 'backward') {
    const changes = reorder(this.effectiveObjects(), ids, where);
    if (changes.length === 0) return;
    for (const c of changes) {
      const o = this.effectiveObjects().find((x) => x.id === c.id);
      if (o) this.#set({ ...o, order: c.order });
    }
    this.#host.changed();
    await this.#send(
      changes.map((c) => c.id),
      () => this.#host.commands.update(changes),
    );
  }

  async setLocked(ids: readonly string[], locked: boolean): Promise<void> {
    const updates = ids.map((id) => ({ id, locked }));
    for (const o of this.effectiveObjects()) {
      if (ids.includes(o.id)) this.#set({ ...o, locked });
    }
    this.#host.changed();
    await this.#send(ids, () => this.#host.commands.update(updates));
  }
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

/** A room object as a creation input: no id, and neither its lock nor its drawing order. */
function withoutId(object: RoomObject): RoomObjectInput {
  const { id: _id, order: _order, locked: _locked, ...rest } = object;
  return rest;
}

/** Do two versions of an object agree on everything an edit changes? */
export function sameShape(a: RoomObject, b: RoomObject): boolean {
  const close = (x: number, y: number) => Math.abs(x - y) < 1e-3;
  return (
    close(a.x, b.x) &&
    close(a.y, b.y) &&
    close(a.widthM, b.widthM) &&
    close(a.depthM, b.depthM) &&
    close(a.rotationDeg, b.rotationDeg) &&
    a.order === b.order &&
    a.locked === b.locked &&
    a.count === b.count &&
    (a.points?.length ?? 0) === (b.points?.length ?? 0) &&
    (a.points ?? []).every((p, i) => {
      const q = (b.points ?? [])[i];
      return q !== undefined && close(p.x, q.x) && close(p.y, q.y);
    })
  );
}
