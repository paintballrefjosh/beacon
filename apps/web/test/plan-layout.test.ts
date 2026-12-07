import { planGesture } from '../src/lib/plan/undo-group.js';
import { roomObjectSchema } from '@beacon/core';
import type { RoomObject, RoomObjectInput } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanController } from '../src/lib/plan/controller.js';
import type { PlanItem } from '../src/lib/plan/controller.js';
import { worldToScreen } from '../src/lib/plan/geometry.js';
import { MoveSender } from '../src/lib/plan/move-sender.js';
import type { MoveEntry } from '../src/lib/plan/move-sender.js';
import { RoomEditor } from '../src/lib/plan/room-editor.js';
import type { RoomMove } from '../src/lib/plan/room-editor.js';
import { roomClipboard } from '../src/state/room-clipboard.js';

const par = { kind: 'par', cells: 1, sizeM: 0.3, widthM: 0.3 } as const;
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const fixture = (id: string, x: number, y: number): PlanItem => ({ id, x, y, yaw: 0, glyph: par });
const box = (x: number, y: number): RoomObjectInput => ({
  type: 'rectangle',
  x,
  y,
  widthM: 1,
  depthM: 1,
  heightM: 0.4,
});

/** The controller and the room editor wired like the plan canvas does, over plain arrays. */
function rig(options: { layout: boolean; objects?: RoomObjectInput[] }) {
  const items = [fixture('a', 1, 2), fixture('b', 3, 2), fixture('c', 1, -3)];
  const objects: RoomObject[] = (options.objects ?? [box(6, 2)]).map((o, i) =>
    roomObjectSchema.parse({ ...o, id: ids(i + 1), order: i }),
  );
  const fixtureSelection: string[] = [];
  const roomSelection: string[] = [];
  const sent: MoveEntry[][] = [];
  const roomMoves: RoomMove[][] = [];
  const blocked = vi.fn();
  const settings = { gridM: 0.5, snap: true, canEdit: options.layout, tool: 'box' as const };
  /** The undo group each sent command carried (fixture moves and room moves). */
  const groups: (string | undefined)[] = [];
  const sender = new MoveSender((moves) => {
    sent.push(moves);
    groups.push(planGesture.options().undoGroup);
    return Promise.resolve();
  });
  const editor = new RoomEditor({
    objects: () => objects,
    selection: () => roomSelection,
    select: (list) => {
      roomSelection.splice(0, roomSelection.length, ...list);
    },
    settings: () => ({
      active: options.layout,
      tool: 'select',
      gridM: 0.5,
      snap: true,
      panTool: false,
    }),
    view: () => controller.view,
    fixtures: {
      selection: () => fixtureSelection,
      select: (list) => {
        fixtureSelection.splice(0, fixtureSelection.length, ...list);
      },
      inRect: (rect) => controller.fixturesInRect(rect),
    },
    changed: () => undefined,
    commands: {
      create: (inputs) =>
        Promise.resolve(
          inputs.map((o, i) => roomObjectSchema.parse({ ...o, id: ids(50 + i), order: 9 })),
        ),
      move: (moves) => {
        roomMoves.push(moves);
        groups.push(planGesture.options().undoGroup);
        return Promise.resolve();
      },
      update: () => Promise.resolve(),
      remove: () => Promise.resolve(),
    },
    placed: () => undefined,
    leaveTool: () => undefined,
    error: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
    baseName: () => 'Person',
  });
  const controller: PlanController = new PlanController({
    room: () => editor,
    items: () => items,
    selection: () => fixtureSelection,
    select: (list) => {
      fixtureSelection.splice(0, fixtureSelection.length, ...list);
    },
    settings: () => settings,
    sender,
    changed: () => undefined,
    blocked,
  });
  controller.setView({ x: 400, y: 500, scale: 50 });
  const at = (x: number, y: number) => worldToScreen(controller.view, { x, y });
  const down = (p: { x: number; y: number }, extra: object = {}) =>
    controller.pointerDown({
      id: 1,
      x: p.x,
      y: p.y,
      button: 0,
      pointerType: 'mouse',
      shift: false,
      ctrl: false,
      alt: false,
      ...extra,
    });
  const move = (p: { x: number; y: number }) =>
    controller.pointerMove({
      id: 1,
      x: p.x,
      y: p.y,
      alt: false,
      shift: false,
      pointerType: 'mouse',
    });
  const up = (p: { x: number; y: number }) => controller.pointerUp({ id: 1, x: p.x, y: p.y });
  const key = (k: string, extra: { shift?: boolean; ctrl?: boolean } = {}) =>
    controller.key({ key: k, shift: false, ctrl: false, ...extra });
  return {
    controller,
    editor,
    items,
    objects,
    fixtureSelection,
    roomSelection,
    sent,
    roomMoves,
    groups,
    blocked,
    at,
    down,
    move,
    up,
    key,
    /** A drag from `from` to `to` (plan meters). */
    async drag(from: [number, number], to: [number, number], extra: object = {}) {
      down(at(...from), extra);
      move(at(...to));
      await up(at(...to));
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
  roomClipboard.clear();
});

describe('outside Edit layout the plan only selects', () => {
  it('a click on a fixture selects it', async () => {
    const r = rig({ layout: false });
    r.down(r.at(1, 2));
    await r.up(r.at(1, 2));
    expect(r.fixtureSelection).toEqual(['a']);
    expect(r.sent).toHaveLength(0);
  });

  it('a drag that starts on a fixture draws a selection box and moves nothing', async () => {
    const r = rig({ layout: false });
    r.down(r.at(1, 2));
    r.move(r.at(2, 1));
    expect(r.controller.lasso).not.toBeNull();
    await r.up(r.at(3.5, 1.5));
    expect(r.fixtureSelection).toEqual(['a', 'b']);
    expect(r.controller.lasso).toBeNull();
    expect(r.sent).toHaveLength(0);
    expect([...r.controller.overlay]).toEqual([]);
  });

  it('Shift or Ctrl adds to the selection and toggles a clicked fixture', async () => {
    const r = rig({ layout: false });
    r.fixtureSelection.push('c');
    await r.drag([0, 3], [4, 1], { shift: true });
    expect(r.fixtureSelection).toEqual(['c', 'a', 'b']);
    r.down(r.at(3, 2), { ctrl: true });
    await r.up(r.at(3, 2));
    expect(r.fixtureSelection).toEqual(['c', 'a']);
  });

  it('never selects or moves room objects', async () => {
    const r = rig({ layout: false });
    await r.drag([6, 2], [7, 3]);
    expect(r.roomSelection).toEqual([]);
    expect(r.roomMoves).toHaveLength(0);
  });

  it('refuses nudges, turning and position commits, and says so', async () => {
    const r = rig({ layout: false });
    r.fixtureSelection.push('a');
    expect(r.key('ArrowRight')).toBe(false);
    expect(r.key('r')).toBe(false);
    expect(r.blocked).toHaveBeenCalledTimes(2);
    await r.controller.commitPositions([{ id: 'a', x: 5, y: 5 }]);
    expect(r.blocked).toHaveBeenCalledTimes(3);
    expect(r.sent).toHaveLength(0);
    // Nothing selected: nothing to refuse.
    r.fixtureSelection.length = 0;
    r.key('ArrowRight');
    expect(r.blocked).toHaveBeenCalledTimes(3);
  });
});

describe('Edit layout', () => {
  it('a box drag selects every fixture and room object inside it', async () => {
    const r = rig({ layout: true });
    await r.drag([0, 3], [7, 1]);
    expect(r.fixtureSelection).toEqual(['a', 'b']);
    expect(r.roomSelection).toEqual([ids(1)]);
    expect(r.sent).toHaveLength(0);
  });

  it('a box drag over only fixtures leaves no room object selected', async () => {
    const r = rig({ layout: true });
    r.roomSelection.push(ids(1));
    await r.drag([0, 3], [4, 1]);
    expect(r.fixtureSelection).toEqual(['a', 'b']);
    expect(r.roomSelection).toEqual([]);
  });

  it('Shift or Ctrl adds the boxed things to the selection', async () => {
    const r = rig({ layout: true });
    r.fixtureSelection.push('c');
    await r.drag([0, 3], [4, 1], { shift: true });
    expect(r.fixtureSelection).toEqual(['c', 'a', 'b']);
    await r.drag([5, 3], [7, 1], { ctrl: true });
    expect(r.fixtureSelection).toEqual(['c', 'a', 'b']);
    expect(r.roomSelection).toEqual([ids(1)]);
  });

  it('a click selects a fixture on its own, and an object on its own', async () => {
    const r = rig({ layout: true });
    r.roomSelection.push(ids(1));
    r.down(r.at(1, 2));
    await r.up(r.at(1, 2));
    expect(r.fixtureSelection).toEqual(['a']);
    expect(r.roomSelection).toEqual([]);
    r.down(r.at(6, 2));
    await r.up(r.at(6, 2));
    expect(r.roomSelection).toEqual([ids(1)]);
    expect(r.fixtureSelection).toEqual([]);
  });

  it('dragging a fixture moves all selected fixtures and room objects by the same offset', async () => {
    const r = rig({ layout: true });
    await r.drag([0, 3], [7, 1]);
    // Pick up fixture a (selected with b and the object) and drag it one meter right, half up.
    r.down(r.at(1, 2));
    r.move(r.at(2, 2.5));
    expect(r.controller.effectiveItems().find((i) => i.id === 'a')).toMatchObject({ x: 2, y: 2.5 });
    expect(r.controller.effectiveItems().find((i) => i.id === 'b')).toMatchObject({ x: 4, y: 2.5 });
    expect(r.controller.effectiveItems().find((i) => i.id === 'c')).toMatchObject({ x: 1, y: -3 });
    expect(r.editor.effectiveObjects()[0]).toMatchObject({ x: 7, y: 2.5 });
    await r.up(r.at(2, 2.5));
    const moved = r.sent.flat();
    expect([...new Set(moved.map((m) => m.id))].sort()).toEqual(['a', 'b']);
    expect(moved.find((m) => m.id === 'b')?.position).toEqual({ x: 4, y: 2.5 });
    expect(r.roomMoves).toEqual([[{ id: ids(1), x: 7, y: 2.5 }]]);
    // Everything stays selected.
    expect(r.fixtureSelection).toEqual(['a', 'b']);
    expect(r.roomSelection).toEqual([ids(1)]);
  });

  it('dragging a room object moves the selected fixtures with it', async () => {
    const r = rig({ layout: true });
    await r.drag([0, 3], [7, 1]);
    await r.drag([6, 2], [5, 3]);
    expect(r.roomMoves).toEqual([[{ id: ids(1), x: 5, y: 3 }]]);
    const moved = r.sent.flat();
    expect(moved.find((m) => m.id === 'a')?.position).toEqual({ x: 0, y: 3 });
    expect(moved.find((m) => m.id === 'b')?.position).toEqual({ x: 2, y: 3 });
    expect(moved.some((m) => m.id === 'c')).toBe(false);
  });

  it('sends the fixtures and the room objects of one drag in one undo group', async () => {
    const r = rig({ layout: true });
    await r.drag([0, 3], [7, 1]);
    r.groups.length = 0;
    await r.drag([6, 2], [5, 3]);
    expect(r.groups.length).toBeGreaterThanOrEqual(2);
    expect(r.groups[0]).toMatch(/^plan-/);
    expect(new Set(r.groups).size).toBe(1);
    // The gesture is over: a later command carries no group.
    expect(planGesture.options()).toEqual({});
    await r.drag([5, 3], [6, 2]);
    expect(r.groups.at(-1)).not.toBe(r.groups[0]);
  });

  it('a click on one of several selected things collapses to it, across both kinds', async () => {
    const r = rig({ layout: true });
    await r.drag([0, 3], [7, 1]);
    r.down(r.at(3, 2));
    await r.up(r.at(3, 2));
    expect(r.fixtureSelection).toEqual(['b']);
    expect(r.roomSelection).toEqual([]);
    expect(r.sent).toHaveLength(0);
  });

  it('Ctrl+A selects every fixture and room object; Escape clears both', () => {
    const r = rig({ layout: true });
    expect(r.key('a', { ctrl: true })).toBe(true);
    expect(r.fixtureSelection).toEqual(['a', 'b', 'c']);
    expect(r.roomSelection).toEqual([ids(1)]);
    expect(r.key('Escape')).toBe(true);
    expect(r.fixtureSelection).toEqual([]);
    expect(r.roomSelection).toEqual([]);
  });

  it('arrow keys nudge both kinds; the fixtures go through the fixture move path', async () => {
    const r = rig({ layout: true });
    r.fixtureSelection.push('a');
    r.roomSelection.push(ids(1));
    expect(r.key('ArrowRight')).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    // The fixture goes through fixture.move (sent as an update and again as the final state).
    expect(new Set(r.sent.flat().map((m) => JSON.stringify(m)))).toEqual(
      new Set([JSON.stringify({ id: 'a', position: { x: 1.5, y: 2 } })]),
    );
    expect(r.roomMoves).toEqual([[{ id: ids(1), x: 6.5, y: 2 }]]);
    expect(r.blocked).not.toHaveBeenCalled();
  });

  describe('copy and paste', () => {
    it('Ctrl+C and Ctrl+V fall through to the fixtures when only fixtures are selected', () => {
      const r = rig({ layout: true });
      r.fixtureSelection.push('a');
      expect(r.key('c', { ctrl: true })).toBe(false);
      roomClipboard.set({ objects: [box(0, 0)], origin: { x: 0, y: 0 }, lastPaste: null });
      expect(r.key('v', { ctrl: true })).toBe(false);
    });

    it('Ctrl+C copies the selected room objects, and Ctrl+V pastes them', () => {
      const r = rig({ layout: true });
      r.roomSelection.push(ids(1));
      expect(r.key('c', { ctrl: true })).toBe(true);
      expect(roomClipboard.get()?.objects).toHaveLength(1);
      expect(r.key('v', { ctrl: true })).toBe(true);
    });

    it('Ctrl+V with nothing selected pastes copied room objects', () => {
      const r = rig({ layout: true });
      roomClipboard.set({ objects: [box(0, 0)], origin: { x: 0, y: 0 }, lastPaste: null });
      expect(r.key('v', { ctrl: true })).toBe(true);
    });

    it('is not ours outside Edit layout', () => {
      const r = rig({ layout: false });
      r.fixtureSelection.push('a');
      expect(r.key('c', { ctrl: true })).toBe(false);
      expect(r.key('v', { ctrl: true })).toBe(false);
    });
  });

  it('shows no rotation handle (and takes no press on it) with an object selected too', async () => {
    const r = rig({ layout: true });
    r.fixtureSelection.push('a');
    r.roomSelection.push(ids(1));
    // Where the handle of a lone fixture would be: pressing there box-selects instead.
    const handle = r.at(1, 2);
    r.down({ x: handle.x, y: handle.y - 40 });
    expect(r.controller.mode).not.toBe('rotate');
    await r.up({ x: handle.x, y: handle.y - 40 });
  });
});
