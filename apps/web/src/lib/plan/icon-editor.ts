import { roundM } from './geometry.js';
import type { Rect, Vec2, View } from './geometry.js';
import { hitIcon, iconsInRect } from './icons.js';
import type { PlanIconItem } from './icons.js';

export interface IconMove {
  /** The group id. */
  id: string;
  x: number;
  y: number;
}

/** What the editor asks the app to do; each runs the matching `group.icon*` command. */
export interface IconCommands {
  move(moves: IconMove[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
}

export interface IconHost {
  /** The icons as the server knows them, in drawing order. */
  items(): readonly PlanIconItem[];
  /** The icons selected in Edit layout. */
  selection(): readonly string[];
  select(ids: string[]): void;
  /** Edit layout is on and the person may change the layout. */
  canEdit(): boolean;
  view(): View;
  /** Something visible changed: schedule a redraw. */
  changed(): void;
  commands: IconCommands;
  /** A click on an icon outside Edit layout: select the group's fixtures (`additive`: add). */
  activate(id: string, additive: boolean): void;
  error(error: unknown): void;
}

/** How long a moved icon outlives the last send waiting for the server's echo. */
const SETTLE_MS = 2500;

/**
 * The icon side of the 2D plan, free of React and the DOM (the counterpart of `RoomEditor`):
 * where the icons are (the server's position, or the optimistic one while one is being moved),
 * what is under the pointer, which are selected. The controller moves icons together with the
 * fixtures and room objects; this class keeps the positions and sends them as one
 * `group.iconMove` when the gesture ends, so a drag is one undo step.
 */
export class IconEditor {
  /** Optimistic positions (meters) by group id while a move is under way or being echoed. */
  readonly overlay = new Map<string, Vec2>();
  hover: string | null = null;
  #settleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #host: IconHost;

  constructor(host: IconHost) {
    this.#host = host;
  }

  dispose(): void {
    clearTimeout(this.#settleTimer);
  }

  /** Icons can be selected and moved (Edit layout). */
  get active(): boolean {
    return this.#host.canEdit();
  }

  get selectedCount(): number {
    return this.#host.selection().length;
  }

  selection(): readonly string[] {
    return this.#host.selection();
  }

  /** The icons at their effective positions (overlay over server). */
  effectiveItems(): PlanIconItem[] {
    return this.#host.items().map((item) => {
      const o = this.overlay.get(item.id);
      return o ? { ...item, x: o.x, y: o.y } : item;
    });
  }

  /** The topmost icon at a canvas point. */
  hit(point: Vec2, touch = false): string | null {
    return hitIcon(this.#host.view(), this.effectiveItems(), point, touch);
  }

  /** The pointer moved with no button down. */
  hoverAt(point: Vec2, touch: boolean): void {
    const id = this.hit(point, touch);
    if (id !== this.hover) {
      this.hover = id;
      this.#host.changed();
    }
  }

  leave(): void {
    if (this.hover !== null) {
      this.hover = null;
      this.#host.changed();
    }
  }

  select(ids: string[]): void {
    this.#host.select(ids);
  }

  /** Clear the icon selection (a fixture or room object was selected on its own). */
  deselect(): void {
    if (this.#host.selection().length > 0) this.#host.select([]);
  }

  selectAll(): void {
    this.#host.select(this.#host.items().map((i) => i.id));
  }

  /** Normal mode: a click on an icon selects the group's fixtures. */
  activate(id: string, additive: boolean): void {
    this.#host.activate(id, additive);
  }

  /** Ids of the icons that touch a box of canvas pixels. */
  inRect(rect: Rect): string[] {
    return iconsInRect(this.#host.view(), this.effectiveItems(), rect);
  }

  /** Where an icon is now (meters), or `null` when it is not on the plan. */
  point(id: string): Vec2 | null {
    const item = this.effectiveItems().find((i) => i.id === id);
    return item ? { x: item.x, y: item.y } : null;
  }

  /** Show an icon at a position now (a drag in progress). */
  set(id: string, x: number, y: number): void {
    this.overlay.set(id, { x: roundM(x), y: roundM(y) });
    this.#host.changed();
  }

  /** Send where `ids` ended up (one `group.iconMove`); the overlay settles on the server's echo. */
  async commit(ids: readonly string[]): Promise<void> {
    const server = new Map(this.#host.items().map((i) => [i.id, i]));
    const moves: IconMove[] = [];
    for (const id of ids) {
      const o = this.overlay.get(id);
      const base = server.get(id);
      if (!o || !base) continue;
      if (Math.abs(base.x - o.x) < 1e-6 && Math.abs(base.y - o.y) < 1e-6) {
        this.overlay.delete(id);
        continue;
      }
      moves.push({ id, x: o.x, y: o.y });
    }
    this.#host.changed();
    if (moves.length === 0) return;
    this.#armSettle();
    try {
      await this.#host.commands.move(moves);
    } catch (error) {
      for (const move of moves) this.overlay.delete(move.id);
      this.#host.changed();
      this.#host.error(error);
    }
  }

  /** Take icons off the plan (the group stays): the selected ones when `ids` is not given. */
  async remove(ids: readonly string[] = this.#host.selection()): Promise<void> {
    const list = [...ids];
    if (list.length === 0) return;
    const gone = new Set(list);
    this.#host.select(this.#host.selection().filter((id) => !gone.has(id)));
    try {
      await this.#host.commands.remove(list);
    } catch (error) {
      this.#host.error(error);
    }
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
    const server = new Map(this.#host.items().map((i) => [i.id, i]));
    for (const [id, o] of [...this.overlay]) {
      const item = server.get(id);
      if (!item || (Math.abs(item.x - o.x) < 1e-4 && Math.abs(item.y - o.y) < 1e-4)) {
        this.overlay.delete(id);
      }
    }
    if (this.overlay.size === 0) clearTimeout(this.#settleTimer);
  }
}
