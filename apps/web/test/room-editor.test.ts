import { roomObjectSchema } from '@beacon/core';
import type { RoomObject, RoomObjectInput } from '@beacon/core';
import { describe, expect, it, vi } from 'vitest';
import { worldToScreen } from '../src/lib/plan/geometry.js';
import type { View } from '../src/lib/plan/geometry.js';
import { RoomEditor } from '../src/lib/plan/room-editor.js';
import type {
  RoomCommands,
  RoomMove,
  RoomPointerInput,
  RoomTool,
  RoomUpdate,
} from '../src/lib/plan/room-editor.js';
import { rotateHandlePoint } from '../src/lib/plan/room-geometry.js';
import { roomClipboard } from '../src/state/room-clipboard.js';

const VIEW: View = { x: 400, y: 300, scale: 50 };
const input: RoomPointerInput = { x: 0, y: 0, shift: false, ctrl: false, alt: false, touch: false };
const at = (x: number, y: number) => worldToScreen(VIEW, { x, y });
const ids = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function setup(
  initial: RoomObjectInput[] = [],
  tool: RoomTool = 'select',
  extra?: { notify?: (event: { kind: 'copied' | 'pasted'; count: number }) => void },
) {
  let objects: RoomObject[] = initial.map((o, i) =>
    roomObjectSchema.parse({ ...o, id: ids(i + 1), order: i }),
  );
  let selection: string[] = [];
  let currentTool = tool;
  let next = 100;
  const log = {
    created: [] as RoomObjectInput[][],
    moved: [] as RoomMove[][],
    updated: [] as RoomUpdate[][],
    removed: [] as string[][],
  };
  const commands: RoomCommands = {
    create: vi.fn((inputs: RoomObjectInput[]) => {
      log.created.push(inputs);
      const made: RoomObject[] = inputs.map((o) =>
        roomObjectSchema.parse({ ...o, id: ids(next++), order: objects.length }),
      );
      objects = [...objects, ...made];
      return Promise.resolve(made);
    }),
    move: vi.fn((moves: RoomMove[]) => {
      log.moved.push(moves);
      return Promise.resolve();
    }),
    update: vi.fn((updates: RoomUpdate[]) => {
      log.updated.push(updates);
      return Promise.resolve();
    }),
    remove: vi.fn((list: string[]) => {
      log.removed.push(list);
      return Promise.resolve();
    }),
  };
  const placed = vi.fn();
  const editor = new RoomEditor({
    objects: () => objects,
    selection: () => selection,
    select: (list) => {
      selection = list;
    },
    settings: () => ({
      active: true,
      tool: currentTool,
      gridM: 0.5,
      snap: false,
      panTool: false,
    }),
    view: () => VIEW,
    changed: () => undefined,
    commands,
    placed,
    leaveTool: () => {
      currentTool = 'select';
    },
    error: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
    baseName: () => 'Person',
    ...(extra ?? {}),
  });
  return {
    editor,
    log,
    placed,
    commands,
    get objects() {
      return objects;
    },
    get selection() {
      return selection;
    },
    setTool: (t: RoomTool) => {
      currentTool = t;
    },
  };
}

async function click(editor: RoomEditor, x: number, y: number, extra = input): Promise<void> {
  const p = at(x, y);
  if (!editor.capture(p, extra)) editor.claim(p, extra);
  await editor.up(p, extra);
}

describe('RoomEditor', () => {
  it('places a person with a click and names it', async () => {
    const t = setup([], 'person');
    await click(t.editor, 1, 2);
    expect(t.log.created).toHaveLength(1);
    expect(t.log.created[0]![0]).toMatchObject({ type: 'person', x: 1, y: 2, name: 'Person 1' });
    expect(t.placed).toHaveBeenCalled();
  });

  it('draws a truss by dragging along it', async () => {
    const t = setup([], 'truss');
    const a = at(-3, 5);
    const b = at(3, 5);
    expect(t.editor.capture(a, input)).toBe(true);
    t.editor.move(at(0, 5), input);
    t.editor.move(b, input);
    await t.editor.up(b, input);
    const made = t.log.created[0]![0]!;
    expect(made.type).toBe('truss');
    expect(made.widthM).toBeCloseTo(6);
    expect(made.x).toBeCloseTo(0);
    expect(made.y).toBeCloseTo(5);
  });

  it('selects an object, drags it, and sends one move command', async () => {
    const t = setup([{ type: 'rectangle', x: 0, y: 0, widthM: 4, depthM: 2, heightM: 0.4 }]);
    const start = at(0, 0);
    expect(t.editor.capture(start, input)).toBe(false);
    expect(t.editor.claim(start, input)).toBe(true);
    expect(t.selection).toEqual([ids(1)]);
    t.editor.move(at(1, 0.5), input);
    t.editor.move(at(2, 1), input);
    expect(t.editor.effectiveObjects()[0]).toMatchObject({ x: 2, y: 1 });
    await t.editor.up(at(2, 1), input);
    expect(t.log.moved).toHaveLength(1);
    expect(t.log.moved[0]![0]).toMatchObject({ id: ids(1), x: 2, y: 1 });
  });

  it('does not move a locked object', async () => {
    const t = setup([
      { type: 'rectangle', x: 0, y: 0, widthM: 4, depthM: 2, heightM: 0.4, locked: true },
    ]);
    t.editor.claim(at(0, 0), input);
    t.editor.move(at(2, 1), input);
    await t.editor.up(at(2, 1), input);
    expect(t.log.moved).toHaveLength(0);
  });

  it('rotates with the handle, in 15 degree steps with Shift', async () => {
    const t = setup([{ type: 'rectangle', x: 0, y: 0, widthM: 2, depthM: 1, heightM: 0.4 }]);
    await click(t.editor, 0, 0);
    const knob = at(
      rotateHandlePoint(t.objects[0]!, VIEW.scale).x,
      rotateHandlePoint(t.objects[0]!, VIEW.scale).y,
    );
    expect(t.editor.capture(knob, input)).toBe(true);
    const shift = { ...input, shift: true };
    // Toward -x (world), which is 90 degrees counter-clockwise from the back (+y).
    const target = at(-3, 0.2);
    t.editor.move(target, shift);
    await t.editor.up(target, shift);
    expect(t.log.moved[0]![0]!.rotationDeg! % 15).toBeCloseTo(0);
    expect(Math.abs(t.log.moved[0]![0]!.rotationDeg!)).toBeGreaterThan(60);
  });

  it('box selects objects and Delete removes the selection', async () => {
    const t = setup([
      { type: 'chair', x: -2, y: 0, widthM: 0.45, depthM: 0.45, heightM: 0.9 },
      { type: 'chair', x: 2, y: 0, widthM: 0.45, depthM: 0.45, heightM: 0.9 },
      { type: 'chair', x: 6, y: 0, widthM: 0.45, depthM: 0.45, heightM: 0.9 },
    ]);
    const a = at(-3, 1);
    const b = at(3, -1);
    expect(t.editor.claim(a, input)).toBe(true);
    t.editor.move(b, input);
    await t.editor.up(b, input);
    expect(t.selection).toEqual([ids(1), ids(2)]);
    t.editor.key({ key: 'Delete', shift: false, ctrl: false });
    await Promise.resolve();
    expect(t.log.removed[0]).toEqual([ids(1), ids(2)]);
  });

  it('is inert when room mode is off', () => {
    const t = setup([]);
    const off = new RoomEditor({
      objects: () => [],
      selection: () => [],
      select: () => undefined,
      settings: () => ({ active: false, tool: 'select', gridM: 0, snap: false, panTool: false }),
      view: () => VIEW,
      changed: () => undefined,
      commands: t.commands,
      placed: () => undefined,
      leaveTool: () => undefined,
      error: () => undefined,
      baseName: () => '',
    });
    expect(off.capture(at(0, 0), input)).toBe(false);
    expect(off.claim(at(0, 0), input)).toBe(false);
    expect(off.key({ key: 'Delete', shift: false, ctrl: false })).toBe(false);
  });

  describe('copy and paste', () => {
    const box = (x: number, y: number, locked = false): RoomObjectInput => ({
      type: 'rectangle',
      x,
      y,
      widthM: 2,
      depthM: 1,
      heightM: 1,
      locked,
    });
    const keys = { shift: false, ctrl: true };

    it('Ctrl+C copies, Ctrl+V pastes new unlocked objects one grid step away, selected', async () => {
      roomClipboard.clear();
      const notify = vi.fn();
      const t = setup([box(2, 3, true), box(4, 3)], 'select', { notify });
      t.editor.key({ key: 'a', ...keys });
      expect(t.selection).toHaveLength(2);
      expect(t.editor.key({ key: 'c', ...keys })).toBe(true);
      expect(notify).toHaveBeenLastCalledWith({ kind: 'copied', count: 2 });
      expect(t.editor.key({ key: 'v', ...keys })).toBe(true);
      await vi.waitFor(() => expect(t.log.created).toHaveLength(1));
      // One command (one undo step), offset by one grid step (+x, -y), never locked.
      const pasted = t.log.created[0] ?? [];
      expect(pasted.map((o) => [o.x, o.y])).toEqual([
        [2.5, 2.5],
        [4.5, 2.5],
      ]);
      expect(pasted.every((o) => !o.locked)).toBe(true);
      await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith({ kind: 'pasted', count: 2 }));
      expect(t.selection).toHaveLength(2);

      // Pasting again keeps stepping away.
      t.editor.key({ key: 'v', ...keys });
      await vi.waitFor(() => expect(t.log.created).toHaveLength(2));
      expect((t.log.created[1] ?? []).map((o) => [o.x, o.y])).toEqual([
        [3, 2],
        [5, 2],
      ]);
    });

    it('Ctrl+V with nothing copied is not handled, and Ctrl+D duplicates', async () => {
      roomClipboard.clear();
      const t = setup([box(0, 1)]);
      expect(t.editor.key({ key: 'v', ...keys })).toBe(false);
      t.editor.key({ key: 'a', ...keys });
      expect(t.editor.key({ key: 'd', ...keys })).toBe(true);
      await vi.waitFor(() => expect(t.log.created).toHaveLength(1));
      expect(t.log.created[0]?.[0]).toMatchObject({ x: 0.5, y: 0.5 });
    });

    it('does nothing at all when room mode is off', () => {
      roomClipboard.clear();
      const off = new RoomEditor({
        objects: () => [],
        selection: () => [],
        select: () => undefined,
        settings: () => ({ active: false, tool: 'select', gridM: 0, snap: false, panTool: false }),
        view: () => VIEW,
        changed: () => undefined,
        commands: setup().commands,
        placed: () => undefined,
        leaveTool: () => undefined,
        error: () => undefined,
        baseName: () => '',
      });
      expect(off.key({ key: 'c', ...keys })).toBe(false);
      expect(off.key({ key: 'v', ...keys })).toBe(false);
      expect(off.key({ key: 'd', ...keys })).toBe(false);
    });
  });
});
