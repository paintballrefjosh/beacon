import { venuePlanSchema } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlanController } from '../src/lib/plan/controller.js';
import type { ControllerHost, PlanItem, PlanTool } from '../src/lib/plan/controller.js';
import { worldToScreen } from '../src/lib/plan/geometry.js';
import { IconEditor } from '../src/lib/plan/icon-editor.js';
import type { IconMove } from '../src/lib/plan/icon-editor.js';
import { ICON_HEIGHT, hitIcon, iconRect, iconWidth, iconsInRect } from '../src/lib/plan/icons.js';
import type { PlanIconItem } from '../src/lib/plan/icons.js';
import { MoveSender } from '../src/lib/plan/move-sender.js';
import { FALLBACK_THEME, drawPlan } from '../src/lib/plan/render.js';
import type { MoveEntry } from '../src/lib/plan/move-sender.js';
import {
  moveMember,
  nestableGroups,
  suggestIconPosition,
  withFixtures,
  withoutFixtures,
} from '../src/lib/groups.js';
import type { Group, GroupId, FixtureId } from '@beacon/core';

const par = { kind: 'par', cells: 1, sizeM: 0.3, widthM: 0.3 } as const;
const fixture = (id: string, x: number, y: number): PlanItem => ({ id, x, y, yaw: 0, glyph: par });
const icon = (id: string, x: number, y: number, fixtureIds: string[] = []): PlanIconItem => ({
  id,
  name: id,
  x,
  y,
  fixtureIds,
});

interface Rig {
  controller: PlanController;
  editor: IconEditor;
  sent: MoveEntry[][];
  moves: IconMove[][];
  removed: string[][];
  activated: { id: string; additive: boolean }[];
  fixtureSelection: string[];
  iconSelection: string[];
  icons: PlanIconItem[];
  settings: { gridM: number; snap: boolean; canEdit: boolean; tool: PlanTool };
  at(x: number, y: number): { x: number; y: number };
}

function rig(
  fixtures: PlanItem[],
  icons: PlanIconItem[],
  overrides: Partial<Rig['settings']> = {},
): Rig {
  const sent: MoveEntry[][] = [];
  const moves: IconMove[][] = [];
  const removed: string[][] = [];
  const activated: { id: string; additive: boolean }[] = [];
  const fixtureSelection: string[] = [];
  const iconSelection: string[] = [];
  const settings = { gridM: 0.5, snap: true, canEdit: true, tool: 'pan' as PlanTool, ...overrides };
  const sender = new MoveSender((entries) => {
    sent.push(entries);
    return Promise.resolve();
  });
  const holder: { controller?: PlanController } = {};
  const editor = new IconEditor({
    items: () => icons,
    selection: () => iconSelection,
    select: (ids) => {
      iconSelection.splice(0, iconSelection.length, ...ids);
    },
    canEdit: () => settings.canEdit,
    view: () => (holder.controller as PlanController).view,
    changed: () => undefined,
    commands: {
      move: (entries) => {
        moves.push(entries);
        return Promise.resolve();
      },
      remove: (ids) => {
        removed.push(ids);
        return Promise.resolve();
      },
    },
    activate: (id, additive) => activated.push({ id, additive }),
    error: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  const host: ControllerHost = {
    items: () => fixtures,
    selection: () => fixtureSelection,
    select: (ids) => {
      fixtureSelection.splice(0, fixtureSelection.length, ...ids);
    },
    settings: () => settings,
    sender,
    changed: () => undefined,
    icons: () => editor,
  };
  const controller = new PlanController(host);
  holder.controller = controller;
  controller.setView({ x: 400, y: 500, scale: 50 });
  return {
    controller,
    editor,
    sent,
    moves,
    removed,
    activated,
    fixtureSelection,
    iconSelection,
    icons,
    settings,
    at: (x, y) => worldToScreen(controller.view, { x, y }),
  };
}

const press = (r: Rig, p: { x: number; y: number }, extra: object = {}) =>
  r.controller.pointerDown({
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
const drag = (r: Rig, p: { x: number; y: number }) =>
  r.controller.pointerMove({
    id: 1,
    x: p.x,
    y: p.y,
    alt: false,
    shift: false,
    pointerType: 'mouse',
  });
const release = (r: Rig, p: { x: number; y: number }) =>
  r.controller.pointerUp({ id: 1, x: p.x, y: p.y });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('icon geometry', () => {
  const view = { x: 400, y: 500, scale: 50 };

  it('has a fixed pixel size that grows with the name, within limits', () => {
    expect(iconWidth('A')).toBe(iconWidth('B'));
    expect(iconWidth('Front wash')).toBeGreaterThan(iconWidth('A'));
    expect(iconWidth('x'.repeat(200))).toBeLessThanOrEqual(176);
    const here = iconRect(view, icon('Front', 1, 2));
    const zoomed = iconRect({ ...view, scale: 5 }, icon('Front', 1, 2));
    expect(here.maxX - here.minX).toBe(zoomed.maxX - zoomed.minX);
    expect(here.maxY - here.minY).toBe(ICON_HEIGHT);
  });

  it('hits the topmost icon and finds the icons a box touches', () => {
    const items = [icon('a', 0, 0), icon('b', 0.1, 0)];
    const c = worldToScreen(view, { x: 0, y: 0 });
    expect(hitIcon(view, items, c)).toBe('b');
    expect(hitIcon(view, items, { x: c.x + 500, y: c.y })).toBeNull();
    const rect = { minX: c.x - 5, maxX: c.x + 5, minY: c.y - 5, maxY: c.y + 5 };
    expect(iconsInRect(view, items, rect)).toEqual(['a', 'b']);
    expect(iconsInRect(view, items, { ...rect, minY: c.y + 200, maxY: c.y + 210 })).toEqual([]);
  });
});

describe('icons outside Edit layout', () => {
  it('a click selects the group (Shift or Ctrl adds) and never moves anything', async () => {
    const r = rig([fixture('f1', 5, 5)], [icon('g1', 1, 2, ['f1'])], { canEdit: false });
    const at = r.at(1, 2);
    press(r, at);
    await release(r, at);
    expect(r.activated).toEqual([{ id: 'g1', additive: false }]);
    press(r, at, { shift: true });
    await release(r, at);
    press(r, at, { ctrl: true });
    await release(r, at);
    expect(r.activated.map((a) => a.additive)).toEqual([false, true, true]);
    expect(r.moves).toEqual([]);
    expect(r.sent).toEqual([]);
  });

  it('a drag from an icon draws a selection box instead of moving it', async () => {
    const r = rig([fixture('f1', 3, 2)], [icon('g1', 1, 2)], { canEdit: false });
    press(r, r.at(1, 2));
    drag(r, r.at(3.5, 1.5));
    expect(r.controller.lasso).not.toBeNull();
    await release(r, r.at(3.5, 1.5));
    expect(r.fixtureSelection).toEqual(['f1']);
    expect(r.activated).toEqual([]);
    expect(r.moves).toEqual([]);
    expect(r.editor.overlay.size).toBe(0);
  });

  it('hovering an icon reports it (the plan outlines its fixtures)', () => {
    const r = rig([], [icon('g1', 1, 2)], { canEdit: false });
    r.controller.pointerMove({
      id: 9,
      ...r.at(1, 2),
      alt: false,
      shift: false,
      pointerType: 'mouse',
    });
    expect(r.editor.hover).toBe('g1');
    r.controller.pointerMove({ id: 9, x: 5, y: 5, alt: false, shift: false, pointerType: 'mouse' });
    expect(r.editor.hover).toBeNull();
  });

  it('Delete leaves the icons alone', () => {
    const r = rig([], [icon('g1', 1, 2)], { canEdit: false });
    r.iconSelection.push('g1');
    r.controller.key({ key: 'Delete', shift: false, ctrl: false });
    expect(r.removed).toEqual([]);
  });
});

describe('icons in Edit layout', () => {
  it('a click selects the icon alone, clearing the fixture selection', async () => {
    const r = rig([fixture('f1', 5, 5)], [icon('g1', 1, 2)]);
    r.fixtureSelection.push('f1');
    press(r, r.at(1, 2));
    await release(r, r.at(1, 2));
    expect(r.iconSelection).toEqual(['g1']);
    expect(r.fixtureSelection).toEqual([]);
    expect(r.activated).toEqual([]);
  });

  it('dragging an icon moves only the icon, snapped, in one group.iconMove', async () => {
    const r = rig([fixture('f1', 1, 3)], [icon('g1', 1, 2, ['f1'])]);
    press(r, r.at(1, 2));
    drag(r, { x: r.at(1, 2).x + 60, y: r.at(1, 2).y - 25 });
    await release(r, { x: r.at(1, 2).x + 60, y: r.at(1, 2).y - 25 });
    expect(r.moves).toEqual([[{ id: 'g1', x: 2, y: 2.5 }]]);
  });

  it('never sends a fixture move when only an icon is dragged', async () => {
    const r = rig([fixture('f1', 1, 3)], [icon('g1', 1, 2, ['f1'])]);
    press(r, r.at(1, 2));
    drag(r, { x: r.at(1, 2).x + 100, y: r.at(1, 2).y + 100 });
    await release(r, { x: r.at(1, 2).x + 100, y: r.at(1, 2).y + 100 });
    expect(r.sent).toEqual([]);
    expect(r.moves).toHaveLength(1);
    expect(r.controller.overlay.size).toBe(0);
  });

  it('a click without dragging sends nothing', async () => {
    const r = rig([], [icon('g1', 1, 2)]);
    press(r, r.at(1, 2));
    await release(r, r.at(1, 2));
    expect(r.moves).toEqual([]);
  });

  it('a selected icon moves together with selected fixtures when either is dragged', async () => {
    const r = rig([fixture('f1', 5, 5)], [icon('g1', 1, 2)]);
    r.iconSelection.push('g1');
    r.fixtureSelection.push('f1');
    // Drag the fixture one meter right: the icon follows by the same offset.
    press(r, r.at(5, 5));
    drag(r, { x: r.at(5, 5).x + 50, y: r.at(5, 5).y });
    await release(r, { x: r.at(5, 5).x + 50, y: r.at(5, 5).y });
    expect(r.sent.flat()).toContainEqual({ id: 'f1', position: { x: 6, y: 5 } });
    expect(r.moves).toEqual([[{ id: 'g1', x: 2, y: 2 }]]);
  });

  it('dragging an icon with selected fixtures moves them all, and the icon never moves them alone', async () => {
    const r = rig([fixture('f1', 5, 5), fixture('f2', 6, 5)], [icon('g1', 1, 2, ['f1'])]);
    r.iconSelection.push('g1');
    r.fixtureSelection.push('f1', 'f2');
    press(r, r.at(1, 2));
    drag(r, { x: r.at(1, 2).x, y: r.at(1, 2).y - 50 });
    await release(r, { x: r.at(1, 2).x, y: r.at(1, 2).y - 50 });
    expect(r.moves).toEqual([[{ id: 'g1', x: 1, y: 3 }]]);
    expect(r.sent.flat().map((m) => m.id)).toContain('f1');
    expect(r.sent.flat().map((m) => m.id)).toContain('f2');
  });

  it('Shift or Ctrl toggles icons into the selection', async () => {
    const r = rig([], [icon('g1', 1, 2), icon('g2', 3, 2)]);
    press(r, r.at(1, 2));
    await release(r, r.at(1, 2));
    press(r, r.at(3, 2), { shift: true });
    await release(r, r.at(3, 2));
    expect(r.iconSelection).toEqual(['g1', 'g2']);
    press(r, r.at(1, 2), { ctrl: true });
    await release(r, r.at(1, 2));
    expect(r.iconSelection).toEqual(['g2']);
  });

  it('Delete and Backspace take the selected icons off the plan, not the group', async () => {
    const r = rig([fixture('f1', 5, 5)], [icon('g1', 1, 2, ['f1']), icon('g2', 3, 2)]);
    r.iconSelection.push('g1');
    expect(r.controller.key({ key: 'Delete', shift: false, ctrl: false })).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(r.removed).toEqual([['g1']]);
    expect(r.iconSelection).toEqual([]);
    r.iconSelection.push('g2');
    r.controller.key({ key: 'Backspace', shift: false, ctrl: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.removed).toEqual([['g1'], ['g2']]);
  });

  it('arrow keys nudge selected icons', async () => {
    const r = rig([], [icon('g1', 1, 2)]);
    r.iconSelection.push('g1');
    r.controller.key({ key: 'ArrowRight', shift: false, ctrl: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.moves).toEqual([[{ id: 'g1', x: 1.5, y: 2 }]]);
  });

  it('a box select takes the icons it touches, and Ctrl+A selects them all', async () => {
    const r = rig([fixture('f1', 3, 2)], [icon('g1', 1, 2), icon('g2', 8, 8)], { tool: 'box' });
    press(r, { x: r.at(0, 3).x, y: r.at(0, 3).y });
    drag(r, r.at(4, 1));
    await release(r, r.at(4, 1));
    expect(r.fixtureSelection).toEqual(['f1']);
    expect(r.iconSelection).toEqual(['g1']);
    r.controller.key({ key: 'a', shift: false, ctrl: true });
    expect(r.fixtureSelection).toEqual(['f1']);
    expect(r.iconSelection).toEqual(['g1', 'g2']);
  });

  it('a click on empty space clears the icon selection', async () => {
    const r = rig([], [icon('g1', 1, 2)]);
    r.iconSelection.push('g1');
    press(r, { x: 700, y: 100 });
    await release(r, { x: 700, y: 100 });
    expect(r.iconSelection).toEqual([]);
  });

  it('clicking one of several selected icons collapses to it on release', async () => {
    const r = rig([], [icon('g1', 1, 2), icon('g2', 3, 2)]);
    r.iconSelection.push('g1', 'g2');
    press(r, r.at(1, 2));
    await release(r, r.at(1, 2));
    expect(r.iconSelection).toEqual(['g1']);
  });
});

describe('IconEditor', () => {
  it('shows the optimistic position until the server catches up', () => {
    const items = [icon('g1', 1, 2)];
    const r = rig([], items);
    r.editor.set('g1', 4, 5);
    expect(r.editor.effectiveItems()[0]).toMatchObject({ x: 4, y: 5 });
    items[0] = icon('g1', 4, 5);
    r.editor.reconcile();
    expect(r.editor.overlay.size).toBe(0);
  });

  it('puts the icon back when the move is refused', async () => {
    const items = [icon('g1', 1, 2)];
    const errors: unknown[] = [];
    const editor = new IconEditor({
      items: () => items,
      selection: () => [],
      select: () => undefined,
      canEdit: () => true,
      view: () => ({ x: 0, y: 0, scale: 50 }),
      changed: () => undefined,
      commands: {
        move: () => Promise.reject(new Error('nope')),
        remove: () => Promise.resolve(),
      },
      activate: () => undefined,
      error: (e) => errors.push(e),
    });
    editor.set('g1', 4, 5);
    await editor.commit(['g1']);
    expect(editor.overlay.size).toBe(0);
    expect(errors).toHaveLength(1);
  });
});

describe('group helpers', () => {
  const g = (id: string, members: Group['members']): Group => ({
    id: id as GroupId,
    number: 1,
    name: id,
    members,
  });
  const f = (id: string) => ({ fixtureId: id as FixtureId });
  const sub = (id: string) => ({ groupId: id as GroupId });

  it('puts a new icon centered above the fixtures, clear of other icons', () => {
    const points = [
      { x: -2, y: 3 },
      { x: 4, y: 5 },
    ];
    expect(suggestIconPosition(points, [], { x: 0, y: 0 })).toEqual({ x: 1, y: 6 });
    // Another icon is already there: stack above it.
    expect(suggestIconPosition(points, [{ x: 1, y: 6 }], { x: 0, y: 0 })).toEqual({ x: 1, y: 6.8 });
    // No fixtures on the plan: the fallback.
    expect(suggestIconPosition([], [], { x: 2, y: 3 })).toEqual({ x: 2, y: 3 });
  });

  it('offers only groups that cannot make a loop, and none twice', () => {
    const a = g('a', [sub('b')]);
    const b = g('b', [f('1')]);
    const c = g('c', []);
    const groups = [a, b, c];
    expect(nestableGroups(a, groups).map((x) => x.id)).toEqual(['c']);
    expect(nestableGroups(b, groups).map((x) => x.id)).toEqual(['c']);
    expect(nestableGroups(c, groups).map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('adds, removes and reorders members', () => {
    const grp = g('a', [f('1'), sub('b'), f('2')]);
    expect(withFixtures(grp, ['2', '3'])).toEqual([f('1'), sub('b'), f('2'), f('3')]);
    expect(withoutFixtures(grp, new Set(['1']))).toEqual([sub('b'), f('2')]);
    expect(moveMember(grp.members, 2, -1)).toEqual([f('1'), f('2'), sub('b')]);
    expect(moveMember(grp.members, 0, -1)).toEqual(grp.members);
    expect(moveMember(grp.members, 2, 5)).toEqual(grp.members);
  });
});

describe('drawing group icons', () => {
  /** A canvas context that records the texts and the dashed rings and ignores the rest. */
  function recorder() {
    const texts: string[] = [];
    const dashed: number[][] = [];
    const strokes: unknown[] = [];
    const target: Record<string, unknown> = {};
    const ctx = new Proxy(target, {
      get(obj, key: string) {
        if (key === 'fillText') return (text: string) => texts.push(text);
        if (key === 'setLineDash') return (dash: number[]) => dashed.push(dash);
        if (key === 'measureText') return (text: string) => ({ width: text.length * 6 });
        if (key in obj) return obj[key];
        return () => undefined;
      },
      set(obj, key: string, value) {
        if (key === 'strokeStyle') strokes.push(value);
        obj[key] = value;
        return true;
      },
    }) as unknown as CanvasRenderingContext2D;
    return { ctx, texts, dashed, strokes };
  }

  const base = {
    width: 800,
    height: 600,
    view: { x: 400, y: 500, scale: 50 },
    plan: venuePlanSchema.parse({}),
    fixtures: [
      {
        id: 'f1',
        x: 1,
        y: 3,
        yaw: 0,
        glyph: par,
        label: '',
        selected: false,
      },
    ],
    backgroundImage: null,
    lasso: null,
    calibration: [],
    theme: FALLBACK_THEME,
    labels: false,
    captions: { meters: (v: string) => v },
  };
  const wash = (over: object = {}) => ({
    ...icon('Front wash', 0.5, 1, ['f1']),
    color: '#e5484d',
    selected: false,
    hovered: false,
    pickedInLayout: false,
    ...over,
  });

  it('writes the group name on the icon, at any zoom', () => {
    for (const scale of [8, 50, 200]) {
      const { ctx, texts } = recorder();
      drawPlan(ctx, {
        ...base,
        view: { x: 400, y: 500, scale },
        icons: { items: [wash()], outlines: [] },
      });
      expect(texts).toContain('Front wash');
    }
  });

  it('rings the fixtures of a hovered or selected group with a dashed outline', () => {
    const plain = recorder();
    drawPlan(plain.ctx, { ...base, icons: { items: [wash()], outlines: [] } });
    const ringed = recorder();
    drawPlan(ringed.ctx, {
      ...base,
      icons: {
        items: [wash({ hovered: true })],
        outlines: [{ fixtureId: 'f1', color: '#e5484d' }],
      },
    });
    expect(ringed.dashed.filter((d) => d.length > 0).length).toBeGreaterThan(
      plain.dashed.filter((d) => d.length > 0).length,
    );
    expect(ringed.strokes).toContain('#e5484d');
  });

  it('draws nothing extra without icons', () => {
    const { ctx, texts } = recorder();
    drawPlan(ctx, base);
    expect(texts).not.toContain('Front wash');
  });
});
