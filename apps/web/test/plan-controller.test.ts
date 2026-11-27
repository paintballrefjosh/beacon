import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanController } from '../src/lib/plan/controller.js';
import type { ControllerHost, PlanItem, PlanTool } from '../src/lib/plan/controller.js';
import { worldToScreen } from '../src/lib/plan/geometry.js';
import { MoveSender } from '../src/lib/plan/move-sender.js';
import type { MoveEntry } from '../src/lib/plan/move-sender.js';

const par = { kind: 'par', cells: 1, sizeM: 0.3, widthM: 0.3 } as const;

interface Rig {
  controller: PlanController;
  sent: MoveEntry[][];
  items: PlanItem[];
  selection: string[];
  settings: { gridM: number; snap: boolean; canEdit: boolean; tool: PlanTool };
  changed: ReturnType<typeof vi.fn>;
  picked: { x: number; y: number }[];
  calibrating: { on: boolean };
  /** Screen position of a plan point. */
  at(x: number, y: number): { x: number; y: number };
}

function rig(items: PlanItem[], overrides: Partial<Rig['settings']> = {}): Rig {
  const sent: MoveEntry[][] = [];
  const selection: string[] = [];
  const settings = { gridM: 0.5, snap: true, canEdit: true, tool: 'pan' as PlanTool, ...overrides };
  const changed = vi.fn();
  const picked: { x: number; y: number }[] = [];
  const calibrating = { on: false };
  const sender = new MoveSender((moves) => {
    sent.push(moves);
    return Promise.resolve();
  });
  const host: ControllerHost = {
    items: () => items,
    selection: () => selection,
    select: (ids) => {
      selection.splice(0, selection.length, ...ids);
    },
    settings: () => settings,
    sender,
    changed,
    calibrating: () => calibrating.on,
    pick: (p) => {
      picked.push(p);
      return true;
    },
  };
  const controller = new PlanController(host);
  controller.setView({ x: 400, y: 500, scale: 50 });
  return {
    controller,
    sent,
    items,
    selection,
    settings,
    changed,
    picked,
    calibrating,
    at: (x, y) => worldToScreen(controller.view, { x, y }),
  };
}

const item = (id: string, x: number, y: number, yaw = 0): PlanItem => ({
  id,
  x,
  y,
  yaw,
  glyph: par,
});

const down = (r: Rig, id: number, p: { x: number; y: number }, extra: object = {}) =>
  r.controller.pointerDown({
    id,
    x: p.x,
    y: p.y,
    button: 0,
    pointerType: 'mouse',
    shift: false,
    ctrl: false,
    alt: false,
    ...extra,
  });
const move = (r: Rig, id: number, p: { x: number; y: number }, extra: object = {}) =>
  r.controller.pointerMove({
    id,
    x: p.x,
    y: p.y,
    alt: false,
    shift: false,
    pointerType: 'mouse',
    ...extra,
  });
const up = (r: Rig, id: number, p: { x: number; y: number }) =>
  r.controller.pointerUp({ id, x: p.x, y: p.y });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('selection', () => {
  it('selects on click, toggles with ctrl/shift and clears on an empty click', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    await (async () => {
      down(r, 1, r.at(1, 2));
      await up(r, 1, r.at(1, 2));
    })();
    expect(r.selection).toEqual(['a']);

    down(r, 1, r.at(3, 2), { ctrl: true });
    await up(r, 1, r.at(3, 2));
    expect(r.selection).toEqual(['a', 'b']);

    down(r, 1, r.at(1, 2), { shift: true });
    await up(r, 1, r.at(1, 2));
    expect(r.selection).toEqual(['b']);

    down(r, 1, { x: 700, y: 100 });
    await up(r, 1, { x: 700, y: 100 });
    expect(r.selection).toEqual([]);
  });

  it('collapses a multi-selection to the clicked fixture only on release without dragging', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    r.selection.push('a', 'b');
    down(r, 1, r.at(1, 2));
    expect(r.selection).toEqual(['a', 'b']);
    await up(r, 1, r.at(1, 2));
    expect(r.selection).toEqual(['a']);
  });

  it('rubber-band selects with shift-drag and adds with ctrl', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2), item('c', 8, 8)]);
    const from = r.at(0, 3);
    const to = r.at(4, 1);
    down(r, 1, from, { shift: true });
    move(r, 1, to);
    expect(r.controller.lasso).not.toBeNull();
    await up(r, 1, to);
    expect(r.selection).toEqual(['a', 'b']);
    expect(r.controller.lasso).toBeNull();
    expect(r.sent).toHaveLength(0);

    // ctrl+shift keeps the old selection and adds.
    const c = r.at(8, 8);
    down(r, 1, { x: c.x - 20, y: c.y - 20 }, { shift: true, ctrl: true });
    move(r, 1, { x: c.x + 20, y: c.y + 20 });
    await up(r, 1, { x: c.x + 20, y: c.y + 20 });
    expect(r.selection).toEqual(['a', 'b', 'c']);
  });

  it('box tool: dragging empty space selects instead of panning', async () => {
    const r = rig([item('a', 1, 2)], { tool: 'box' });
    const before = { ...r.controller.view };
    down(r, 1, r.at(0, 3));
    move(r, 1, r.at(2, 1));
    await up(r, 1, r.at(2, 1));
    expect(r.selection).toEqual(['a']);
    expect(r.controller.view).toEqual(before);
  });

  it('box tool: Space+drag, middle-drag and two fingers still pan', async () => {
    const r = rig([item('a', 1, 2)], { tool: 'box' });
    // Space held: a left drag from empty space pans, no lasso.
    down(r, 1, { x: 100, y: 100 }, { space: true });
    expect(r.controller.lasso).toBeNull();
    move(r, 1, { x: 130, y: 90 });
    await up(r, 1, { x: 130, y: 90 });
    expect(r.controller.view).toMatchObject({ x: 430, y: 490, scale: 50 });
    expect(r.selection).toEqual([]);

    // Space held over a fixture: it pans, the fixture is neither selected nor moved.
    const onFixture = r.at(1, 2);
    const before = { ...r.controller.view };
    down(r, 1, onFixture, { space: true });
    move(r, 1, { x: onFixture.x + 40, y: onFixture.y });
    await up(r, 1, { x: onFixture.x + 40, y: onFixture.y });
    expect(r.controller.view.x).toBe(before.x + 40);
    expect(r.selection).toEqual([]);
    expect(r.sent).toHaveLength(0);

    // The middle button pans.
    const start = { ...r.controller.view };
    down(r, 1, { x: 300, y: 300 }, { button: 1 });
    move(r, 1, { x: 310, y: 320 });
    await up(r, 1, { x: 310, y: 320 });
    expect(r.controller.view).toMatchObject({ x: start.x + 10, y: start.y + 20 });

    // Two touches pan and zoom, and cancel any lasso the first finger began.
    const touch = { pointerType: 'touch' };
    const second = { ...r.controller.view };
    down(r, 1, { x: 200, y: 200 }, touch);
    down(r, 2, { x: 300, y: 200 }, touch);
    expect(r.controller.lasso).toBeNull();
    move(r, 1, { x: 220, y: 230 }, touch);
    move(r, 2, { x: 320, y: 230 }, touch);
    await up(r, 2, { x: 320, y: 230 });
    await up(r, 1, { x: 220, y: 230 });
    expect(r.controller.view.x).toBeCloseTo(second.x + 20, 6);
    expect(r.controller.view.y).toBeCloseTo(second.y + 30, 6);
    expect(r.selection).toEqual([]);

    // The wheel zooms around the cursor in any tool.
    const scale = r.controller.view.scale;
    r.controller.wheel({ x: 400, y: 300 }, -200, false);
    expect(r.controller.view.scale).toBeGreaterThan(scale);
  });

  it('ctrl+A selects everything and Escape clears', () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    expect(r.controller.key({ key: 'a', shift: false, ctrl: true })).toBe(true);
    expect(r.selection).toEqual(['a', 'b']);
    expect(r.controller.key({ key: 'Escape', shift: false, ctrl: false })).toBe(true);
    expect(r.selection).toEqual([]);
  });

  it('viewers can select but never move', async () => {
    const r = rig([item('a', 1, 2)], { canEdit: false });
    down(r, 1, r.at(1, 2));
    move(r, 1, r.at(2, 3));
    await up(r, 1, r.at(2, 3));
    expect(r.selection).toEqual(['a']);
    expect(r.sent).toHaveLength(0);
    r.controller.key({ key: 'ArrowRight', shift: false, ctrl: false });
    expect(r.sent).toHaveLength(0);
  });
});

describe('view', () => {
  it('pans by dragging empty space and zooms around the cursor with the wheel', async () => {
    const r = rig([]);
    down(r, 1, { x: 100, y: 100 });
    move(r, 1, { x: 130, y: 90 });
    await up(r, 1, { x: 130, y: 90 });
    expect(r.controller.view).toMatchObject({ x: 430, y: 490, scale: 50 });

    const anchor = { x: 200, y: 200 };
    const before = r.controller.toWorld(anchor);
    r.controller.wheel(anchor, -200, false);
    const after = r.controller.toWorld(anchor);
    expect(r.controller.view.scale).toBeGreaterThan(50);
    expect(after.x).toBeCloseTo(before.x, 9);
    expect(after.y).toBeCloseTo(before.y, 9);
  });

  it('pinches with two pointers: zoom and pan together', async () => {
    const r = rig([]);
    down(r, 1, { x: 300, y: 300 }, { pointerType: 'touch' });
    down(r, 2, { x: 400, y: 300 }, { pointerType: 'touch' });
    const anchor = r.controller.toWorld({ x: 350, y: 300 });
    move(r, 1, { x: 250, y: 300 }, { pointerType: 'touch' });
    move(r, 2, { x: 450, y: 300 }, { pointerType: 'touch' });
    expect(r.controller.view.scale).toBeCloseTo(100, 6);
    const under = r.controller.toWorld({ x: 350, y: 300 });
    expect(under.x).toBeCloseTo(anchor.x, 6);
    expect(under.y).toBeCloseTo(anchor.y, 6);
    await up(r, 2, { x: 450, y: 300 });
    await up(r, 1, { x: 250, y: 300 });
    expect(r.controller.mode).toBe('idle');
  });

  it('middle button pans even over a fixture', async () => {
    const r = rig([item('a', 1, 2)]);
    down(r, 1, r.at(1, 2), { button: 1 });
    move(r, 1, { x: r.at(1, 2).x + 20, y: r.at(1, 2).y });
    await up(r, 1, r.at(1, 2));
    expect(r.controller.view.x).toBe(420);
    expect(r.selection).toEqual([]);
  });
});

describe('view adjustment flag', () => {
  it('is set by panning and zooming and cleared by setView (fit)', async () => {
    const r = rig([]);
    expect(r.controller.viewAdjusted).toBe(false);
    r.controller.wheel({ x: 10, y: 10 }, -100, false);
    expect(r.controller.viewAdjusted).toBe(true);
    r.controller.setView({ x: 0, y: 0, scale: 30 });
    expect(r.controller.viewAdjusted).toBe(false);
    down(r, 1, { x: 100, y: 100 });
    move(r, 1, { x: 140, y: 100 });
    await up(r, 1, { x: 140, y: 100 });
    expect(r.controller.viewAdjusted).toBe(true);
  });
});

describe('dragging fixtures', () => {
  it('moves the selection with grid snapping, throttled at about 20 Hz, with a final move on drop', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    r.selection.push('a', 'b');
    const start = r.at(1, 2);
    down(r, 1, start);

    // Many pointer moves within one frame interval: one leading send, the rest coalesced.
    for (let i = 1; i <= 10; i++) {
      move(r, 1, { x: start.x + i * 4, y: start.y });
      vi.advanceTimersByTime(10);
    }
    await vi.advanceTimersByTimeAsync(0);
    // 100 ms elapsed with moves every 10 ms: at most ~1 + 100/50 requests.
    expect(r.sent.length).toBeGreaterThanOrEqual(2);
    expect(r.sent.length).toBeLessThanOrEqual(4);
    const first = r.sent[0] ?? [];
    expect(first.map((m) => m.id).sort()).toEqual(['a', 'b']);

    const end = { x: start.x + 40, y: start.y };
    move(r, 1, end);
    // Optimistic positions are shown at once.
    expect(r.controller.effectiveItems().map((i) => [i.id, i.x])).toEqual([
      ['a', 2],
      ['b', 4],
    ]);
    const drop = up(r, 1, end);
    await vi.runAllTimersAsync();
    await drop;

    const last = r.sent[r.sent.length - 1] ?? [];
    // 40 px at 50 px/m = 0.8 m; the anchor (a, 1 m) lands on the 0.5 m grid: 1.8 -> 2.0.
    const byId = Object.fromEntries(last.map((m) => [m.id, m.position]));
    expect(byId['a']).toEqual({ x: 2, y: 2 });
    expect(byId['b']).toEqual({ x: 4, y: 2 });
  });

  it('holding Alt bypasses snapping', async () => {
    const r = rig([item('a', 1, 2)]);
    const start = r.at(1, 2);
    down(r, 1, start);
    move(r, 1, { x: start.x + 13, y: start.y - 7 }, { alt: true });
    const drop = up(r, 1, { x: start.x + 13, y: start.y - 7 });
    await vi.runAllTimersAsync();
    await drop;
    const last = r.sent[r.sent.length - 1]?.[0];
    expect(last?.position).toEqual({ x: 1.26, y: 2.14 });
  });

  it('does not start a drag below the movement threshold', async () => {
    const r = rig([item('a', 1, 2)]);
    const start = r.at(1, 2);
    down(r, 1, start);
    move(r, 1, { x: start.x + 2, y: start.y + 1 });
    await up(r, 1, { x: start.x + 2, y: start.y + 1 });
    await vi.runAllTimersAsync();
    expect(r.sent).toHaveLength(0);
    expect(r.selection).toEqual(['a']);
  });

  it('drags an unselected fixture on its own (selecting it first)', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    r.selection.push('a');
    const start = r.at(3, 2);
    down(r, 1, start);
    expect(r.selection).toEqual(['b']);
    move(r, 1, { x: start.x, y: start.y + 50 });
    const drop = up(r, 1, { x: start.x, y: start.y + 50 });
    await vi.runAllTimersAsync();
    await drop;
    const ids = new Set(r.sent.flat().map((m) => m.id));
    expect([...ids]).toEqual(['b']);
  });

  it('drops the optimistic position once the server shows it, or after a timeout', async () => {
    const r = rig([item('a', 1, 2)]);
    const start = r.at(1, 2);
    down(r, 1, start);
    move(r, 1, { x: start.x + 50, y: start.y });
    const drop = up(r, 1, { x: start.x + 50, y: start.y });
    await vi.runAllTimersAsync();
    await drop;
    expect(r.controller.overlay.size).toBe(0); // the settle timeout fired in runAllTimers

    down(r, 1, r.at(1, 2));
    const s2 = r.at(1, 2);
    move(r, 1, { x: s2.x + 50, y: s2.y });
    await up(r, 1, { x: s2.x + 50, y: s2.y });
    expect(r.controller.overlay.get('a')).toMatchObject({ x: 2, y: 2 });
    // The server catches up (as show.changes patches the cache).
    r.items[0] = item('a', 2, 2);
    r.controller.reconcile();
    expect(r.controller.overlay.size).toBe(0);
  });
});

describe('keyboard', () => {
  it('nudges by the grid, or by 0.1 m with shift, in one bulk move', async () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    r.selection.push('a', 'b');
    r.controller.key({ key: 'ArrowRight', shift: false, ctrl: false });
    await vi.runAllTimersAsync();
    expect(r.sent[0]?.map((m) => m.position)).toEqual([
      { x: 1.5, y: 2 },
      { x: 3.5, y: 2 },
    ]);
    // The server echoes the first nudge.
    r.items.splice(0, 2, item('a', 1.5, 2), item('b', 3.5, 2));
    r.controller.reconcile();
    r.controller.key({ key: 'ArrowUp', shift: true, ctrl: false });
    await vi.runAllTimersAsync();
    const last = r.sent[r.sent.length - 1] ?? [];
    expect(last.map((m) => m.position)).toEqual([
      { x: 1.5, y: 2.1 },
      { x: 3.5, y: 2.1 },
    ]);
  });

  it('rotates by 15 degrees with R and back with Shift+R', async () => {
    const r = rig([item('a', 1, 2, 350)]);
    r.selection.push('a');
    r.controller.key({ key: 'r', shift: false, ctrl: false });
    await vi.runAllTimersAsync();
    expect(r.sent.flat().some((m) => m.rotation?.z === 5)).toBe(true);
    r.items.splice(0, 1, item('a', 1, 2, 5));
    r.controller.reconcile();
    r.controller.key({ key: 'R', shift: true, ctrl: false });
    await vi.runAllTimersAsync();
    const last = r.sent[r.sent.length - 1]?.[0];
    expect(last?.rotation?.z).toBe(350);
  });

  it('ignores keys without a selection', () => {
    const r = rig([item('a', 1, 2)]);
    expect(r.controller.key({ key: 'ArrowRight', shift: false, ctrl: false })).toBe(false);
    expect(r.sent).toHaveLength(0);
  });
});

describe('rotation handle and calibration picking', () => {
  it('turns a single selected fixture by dragging its handle', async () => {
    const r = rig([item('a', 2, 4, 0)]);
    r.selection.push('a');
    const c = r.at(2, 4);
    // The handle of a fixture facing downstage sits below it on screen.
    const handle = { x: c.x, y: c.y + 0.15 * 50 + 22 };
    down(r, 1, handle);
    // Pointer to the right of the fixture: yaw 90 degrees (facing audience-right).
    const to = { x: c.x + 80, y: c.y };
    move(r, 1, to);
    const drop = up(r, 1, to);
    await vi.runAllTimersAsync();
    await drop;
    const last = r.sent[r.sent.length - 1]?.[0];
    expect(last?.rotation?.z).toBeCloseTo(90, 0);
    expect(r.selection).toEqual(['a']);
  });

  it('shift snaps the handle to 15 degree steps', async () => {
    const r = rig([item('a', 2, 4, 0)]);
    r.selection.push('a');
    const c = r.at(2, 4);
    down(r, 1, { x: c.x, y: c.y + 0.15 * 50 + 22 });
    // About 33 degrees from "down" towards the right.
    const to = { x: c.x + Math.sin(0.58) * 80, y: c.y + Math.cos(0.58) * 80 };
    move(r, 1, to, { shift: true });
    const drop = up(r, 1, to);
    await vi.runAllTimersAsync();
    await drop;
    const yaws = r.sent.flat().flatMap((m) => (m.rotation?.z === undefined ? [] : [m.rotation.z]));
    expect(yaws.every((y) => y % 15 === 0)).toBe(true);
  });

  it('while calibrating, a click picks a plan point instead of selecting', async () => {
    const r = rig([item('a', 1, 2)]);
    r.calibrating.on = true;
    const p = r.at(1, 2);
    down(r, 1, p);
    await up(r, 1, p);
    expect(r.picked).toHaveLength(1);
    expect(r.picked[0]?.x).toBeCloseTo(1, 6);
    expect(r.picked[0]?.y).toBeCloseTo(2, 6);
    expect(r.selection).toEqual([]);
  });
});

describe('the right button and the context menu', () => {
  it('finds the fixture under a point and where a fixture is on the screen', () => {
    const r = rig([item('a', 1, 2), item('b', 3, 2)]);
    expect(r.controller.fixtureAt(r.at(3, 2))).toBe('b');
    expect(r.controller.fixtureAt({ x: 5, y: 5 })).toBeNull();
    expect(r.controller.screenOf('a')).toEqual(r.at(1, 2));
    expect(r.controller.screenOf('nope')).toBeNull();
  });

  it('a right press that does not move is a click (the menu), a right drag pans', async () => {
    const r = rig([item('a', 1, 2)]);
    const spot = r.at(1, 2);
    down(r, 1, spot, { button: 2 });
    await up(r, 1, spot);
    expect(r.controller.panned).toBe(false);
    // It selected nothing: the menu does that.
    expect(r.selection).toEqual([]);

    const start = { ...r.controller.view };
    down(r, 1, { x: 300, y: 300 }, { button: 2 });
    move(r, 1, { x: 330, y: 300 });
    await up(r, 1, { x: 330, y: 300 });
    expect(r.controller.panned).toBe(true);
    expect(r.controller.view.x).toBe(start.x + 30);
  });
});
