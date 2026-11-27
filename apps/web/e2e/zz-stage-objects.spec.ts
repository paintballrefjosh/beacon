import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * The stage, UPSTAGE and AUDIENCE are ordinary room objects: select, move, resize and delete
 * them in Edit layout, undo, and see the 3D view follow. Also Ctrl+C / Ctrl+V / Ctrl+D of room
 * objects, Edit layout as the one mode that moves fixtures and room objects (and the plan lock
 * being gone), and what the view label says while a cue is shown.
 *
 * Own server with the real engine (WebGL) on E2E_PORT + 15. With E2E_SHOTS set the 2D and 3D
 * views and the new controls are photographed at 1366x768 in dark and light.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 15;
const BASE = `http://127.0.0.1:${PORT}`;
const DESKTOP = { width: 1366, height: 768 };

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-stage-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new RealEngine(),
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.listen();
  stopServer = async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE });
test.describe.configure({ mode: 'serial' });

/** The same screenshot in the dark and the light theme (switched on the page itself). */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${SHOTS}/stage-${name}-${value}.png` });
  }
  await theme('dark');
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/?vizDebug#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  await expect(close.first()).toBeVisible();
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** Drag a panel's tab onto the edge of another panel to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error('cannot split: tab or target not found');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

const roomSchema = z.array(
  z.object({
    id: z.string(),
    type: z.string(),
    name: z.string(),
    x: z.number(),
    y: z.number(),
    widthM: z.number(),
    depthM: z.number(),
    rotationDeg: z.number(),
    order: z.number(),
    locked: z.boolean(),
  }),
);
const fixtureSchema = z.array(
  z.object({ id: z.string(), position: z.object({ x: z.number(), y: z.number() }) }),
);
const cueSchema = z.object({ id: z.string() });

interface VizDebug {
  roomObjects(): { objects: number; meshes: number; labels: number; triangles: number };
  renderNow(): void;
}
type VizWindow = Window & { __beaconViz?: VizDebug };

const uid = () => crypto.randomUUID();
let admin: BeaconClient;
const listRoom = () => admin.request('GET', '/room-objects', { schema: roomSchema });
const listFixtures = () => admin.request('GET', '/fixtures', { schema: fixtureSchema });
const byName = (list: z.infer<typeof roomSchema>, name: string) =>
  list.find((o) => o.name === name);

/** Where world meters are on the screen, from the view the plan publishes on its canvas. */
async function screenOf(canvas: Locator) {
  let last = '';
  for (let i = 0; i < 40; i++) {
    const now = `${await canvas.getAttribute('data-view')}|${JSON.stringify(await canvas.boundingBox())}`;
    if (now === last) break;
    last = now;
    await canvas.page().waitForTimeout(150);
  }
  const view = await canvas.getAttribute('data-view');
  const box = await canvas.boundingBox();
  if (!view || !box) throw new Error('the plan has not drawn yet');
  const [vx, vy, scale] = view.split(',').map(Number) as [number, number, number];
  return (x: number, y: number) => ({ x: box.x + vx + x * scale, y: box.y + vy - y * scale });
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move((from.x + to.x) / 2, (from.y + to.y) / 2, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 6 });
  await page.mouse.up();
}

test('seed a venue with a rig and a cuelist', async () => {
  admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Stage hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Stage', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const profile = {
    id: uid(),
    manufacturer: 'Acme',
    model: 'LED Par',
    shortName: 'Par',
    source: 'user',
    physical: { beamAngleDeg: [30, 30] },
    modes: [
      {
        id: uid(),
        name: 'Standard',
        footprint: 4,
        channels: ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
          offset,
          attribute,
        })),
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 2,
    name: 'Par {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -2, y: 4.5, z: 5 },
    spacing: { x: 4, y: 0, z: 0 },
  });
  const fixtures = await listFixtures();
  expect(fixtures).toHaveLength(2);
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const values = Object.fromEntries(
    fixtures.map((f) => [
      f.id,
      {
        Dimmer: { kind: 'raw', value: 1 },
        Color: { kind: 'color', color: { r: 1, g: 0, b: 0, whiteBoost: false } },
      },
    ]),
  );
  for (const [number, name] of [
    ['1', 'Intro'],
    ['2', 'Song'],
  ] as const) {
    const cue = cueSchema.parse(
      await admin.rawCommand('cue.create', { cuelistId: list.id, number, name, values }),
    );
    await admin.rawCommand('cue.setTiming', { cueId: cue.id, timing: { fadeSec: 0 } });
  }

  // A new venue is seeded with the stage and the two captions, once.
  const room = await listRoom();
  expect(room.map((o) => [o.type, o.name]).sort()).toEqual([
    ['label', 'AUDIENCE'],
    ['label', 'UPSTAGE'],
    ['stage', ''],
  ]);
});

test('the stage and its captions can be selected, moved, resized and deleted; undo; 3D follows', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^3D Visualizer/);
  await split(page, '3D Visualizer', '2D Plan', 'right');
  await dockTab(page, '2D Plan').first().click();
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);

  const viz = () => page.evaluate(() => (window as VizWindow).__beaconViz?.roomObjects() ?? null);
  await expect.poll(viz).toMatchObject({ objects: 3 });
  await shots(page, '2d-default');

  const toggle = page.getByTestId('plan-layout-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('room-palette')).toBeVisible();

  // Select the stage (a click on the deck, away from fixtures).
  const stage = (await listRoom()).find((o) => o.type === 'stage')!;
  let at = await screenOf(canvas);
  const onDeck = at(stage.x + 7, stage.y - 3);
  await page.mouse.click(onDeck.x, onDeck.y);
  await expect(page.getByTestId('room-panel')).toBeVisible();
  const width = page.getByRole('textbox', { name: /^Width/ });
  await expect(width).toHaveValue(/^20/);
  await shots(page, '2d-edit-selected');

  // Move it: now it is selected, dragging the deck moves it 1 m to the right and 1 m upstage.
  const grab = at(stage.x + 7, stage.y - 3);
  const drop = at(stage.x + 8, stage.y - 2);
  await drag(page, grab, drop);
  await expect
    .poll(async () => (await listRoom()).find((o) => o.id === stage.id)?.x)
    .toBeCloseTo(stage.x + 1, 0);
  const moved = (await listRoom()).find((o) => o.id === stage.id)!;

  // Resize it with the panel.
  await width.fill('14');
  await width.press('Enter');
  await expect.poll(async () => (await listRoom()).find((o) => o.id === stage.id)?.widthM).toBe(14);

  // 3D draws the same room: still three objects, the scene renders.
  await expect.poll(viz).toMatchObject({ objects: 3 });
  await page.evaluate(() => (window as VizWindow).__beaconViz?.renderNow());

  // Delete the AUDIENCE caption, then bring it back with undo.
  at = await screenOf(canvas);
  const audience = byName(await listRoom(), 'AUDIENCE')!;
  const label = at(audience.x, audience.y);
  await page.mouse.click(label.x, label.y);
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('AUDIENCE');
  await page.getByTestId('plan-canvas-wrap').press('Delete');
  await expect.poll(async () => byName(await listRoom(), 'AUDIENCE')).toBeUndefined();
  await expect.poll(viz).toMatchObject({ objects: 2 });
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect.poll(async () => byName(await listRoom(), 'AUDIENCE')).toBeDefined();
  await expect.poll(viz).toMatchObject({ objects: 3 });

  // Undo the resize and the move.
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect
    .poll(async () => (await listRoom()).find((o) => o.id === stage.id)?.widthM)
    .toBe(stage.widthM);
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect
    .poll(async () => (await listRoom()).find((o) => o.id === stage.id)?.x)
    .toBeCloseTo(stage.x, 0);
  expect(moved.x).not.toBeCloseTo(stage.x, 0);

  // The Edit layout button is highlighted and pulses while the mode is on.
  await shots(page, '2d-room-button-active');
  await page.getByTestId('plan-canvas-wrap').press('Escape');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('room-palette')).toHaveCount(0);

  // The venue is never re-seeded: deleting the stage and reloading leaves it deleted.
  await admin.rawCommand('room.delete', { ids: [stage.id] });
  await page.reload();
  await expect(page.getByTestId('plan-canvas')).toHaveAttribute('data-view', /.+/);
  expect((await listRoom()).some((o) => o.type === 'stage')).toBe(false);
  await expect.poll(viz).toMatchObject({ objects: 2 });
  await admin.rawCommand('room.create', {
    objects: [
      {
        type: 'stage',
        x: stage.x,
        y: stage.y,
        widthM: stage.widthM,
        depthM: stage.depthM,
        heightM: 0,
        order: stage.order,
      },
    ],
  });
  await expect.poll(viz).toMatchObject({ objects: 3 });
  await shots(page, '3d-default');
});

test('Ctrl+C, Ctrl+V and Ctrl+D copy room objects in Edit layout only', async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize(DESKTOP);
  await admin.rawCommand('room.create', {
    objects: [
      {
        type: 'person',
        name: 'Vocal 1',
        x: -2,
        y: 3,
        widthM: 0.5,
        depthM: 0.4,
        heightM: 1.75,
      },
    ],
  });
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  const wrap = page.getByTestId('plan-canvas-wrap');
  const count = async () => (await listRoom()).length;
  const start = await count();

  // Outside Edit layout the keys are not ours: nothing is created.
  await wrap.focus();
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+d');
  await page.waitForTimeout(400);
  expect(await count()).toBe(start);

  await page.getByTestId('plan-layout-toggle').click();
  let at = await screenOf(canvas);
  const vocal = byName(await listRoom(), 'Vocal 1')!;
  const p = at(vocal.x, vocal.y);
  await page.mouse.click(p.x, p.y);
  await wrap.focus();
  await page.keyboard.press('Control+c');
  await expect(page.getByRole('status').filter({ hasText: 'Copied 1 room object' })).toBeVisible();
  await page.keyboard.press('Control+v');
  await expect.poll(count).toBe(start + 1);
  await expect(page.getByRole('status').filter({ hasText: 'Pasted 1 room object' })).toBeVisible();
  const first = (await listRoom()).filter((o) => o.name.startsWith('Vocal') && o.id !== vocal.id);
  expect(first).toHaveLength(1);
  // One grid step to the right and down, a new id, unlocked, selected.
  expect(first[0]!.x).toBeGreaterThan(vocal.x);
  expect(first[0]!.y).toBeLessThan(vocal.y);
  expect(first[0]!.locked).toBe(false);
  await shots(page, '2d-pasted');

  // Pasting again steps further away, and Ctrl+D duplicates the selection (the new copy).
  await page.keyboard.press('Control+v');
  await expect.poll(count).toBe(start + 2);
  await page.keyboard.press('Control+d');
  await expect.poll(count).toBe(start + 3);
  // Each Ctrl+Z takes back exactly one of them.
  await page.keyboard.press('Control+z');
  await expect.poll(count).toBe(start + 2);
  await page.keyboard.press('Control+z');
  await expect.poll(count).toBe(start + 1);

  const before0 = await count();

  // The right-click menu has Copy, Paste and Duplicate.
  at = await screenOf(canvas);
  const menuAt = at(vocal.x, vocal.y);
  await page.mouse.click(menuAt.x, menuAt.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Room object' });
  await expect(menu.getByRole('menuitem', { name: /^Copy/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^Paste/ })).toBeEnabled();
  await expect(menu.getByRole('menuitem', { name: /^Duplicate/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Typing in a text field never copies or pastes room objects.
  await page.getByRole('textbox', { name: 'Name' }).focus();
  const before = await count();
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+d');
  await page.waitForTimeout(400);
  expect(await count()).toBe(before);

  // With a fixture selected and no room object, Ctrl+C is the fixture copy (it says there is
  // nothing to copy, as the fixtures hold no values), not a room copy.
  const [firstPar] = (await listFixtures()).sort((a, b) => a.position.x - b.position.x);
  const parAt = (await screenOf(canvas))(firstPar!.position.x, firstPar!.position.y);
  await page.mouse.click(parAt.x, parAt.y);
  await expect(page.getByText('1 selected').first()).toBeVisible();
  await wrap.focus();
  await page.keyboard.press('Control+c');
  await expect(
    page.getByRole('status').filter({ hasText: 'Nothing to copy' }).first(),
  ).toBeVisible();
  expect(await count()).toBe(before0);
  // The selection is shared with the server: leave none behind.
  await page.keyboard.press('Escape');
});

test('Edit layout is the one mode that moves things; the plan lock is gone', async ({ page }) => {
  test.setTimeout(240_000);
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^3D Visualizer/);
  await split(page, '3D Visualizer', '2D Plan', 'right');
  await dockTab(page, '2D Plan').first().click();
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  const wrap = page.getByTestId('plan-canvas-wrap');

  // No lock buttons any more, in 2D or in 3D; the only mode switch is Edit layout.
  await expect(page.getByTestId('plan-lock-toggle')).toHaveCount(0);
  await expect(page.getByTestId('viz-lock-toggle')).toHaveCount(0);
  const layout = page.getByTestId('plan-layout-toggle');
  await expect(layout).toHaveText('Edit layout');
  await expect(layout).toHaveAttribute('aria-pressed', 'false');
  // The old Room button is gone.
  await expect(page.getByTestId('plan-room-toggle')).toHaveCount(0);

  // A chair between the two PARs' row and the audience.
  await admin.rawCommand('room.create', {
    objects: [
      {
        type: 'chair',
        name: 'Layout chair',
        x: 0,
        y: 5.5,
        widthM: 0.45,
        depthM: 0.45,
        heightM: 0.9,
      },
    ],
  });
  const chair = byName(await listRoom(), 'Layout chair')!;
  const [par1, par2] = (await listFixtures()).sort((a, b) => a.position.x - b.position.x);
  const start = {
    par1: { ...par1!.position },
    par2: { ...par2!.position },
  };
  const positions = async () => {
    const list = await listFixtures();
    return {
      par1: list.find((f) => f.id === par1!.id)!.position,
      par2: list.find((f) => f.id === par2!.id)!.position,
    };
  };
  const selectedCount = page.getByTestId('plan-selected-count');
  // At half the screen the 2D plan's header (and the arrange row in Edit layout) stay one row.
  const oneRow = async (testId: string) => {
    const height = await page
      .getByTestId(testId)
      .evaluate((el) => el.parentElement?.getBoundingClientRect().height ?? 0);
    expect(height).toBeLessThan(60);
  };
  let at = await screenOf(canvas);
  await shots(page, 'layout-normal');

  // ---- Outside Edit layout: selecting only --------------------------------------------------
  // A drag that starts on a fixture draws a selection box: it selects both PARs and moves none.
  const p1 = at(start.par1.x, start.par1.y);
  const p2 = at(start.par2.x, start.par2.y);
  await drag(page, { x: p1.x - 5, y: p1.y - 5 }, { x: p2.x + 40, y: p2.y + 40 });
  await expect(selectedCount).toHaveText('2 selected');
  await oneRow('plan-view-label');
  await page.waitForTimeout(500);
  expect(await positions()).toEqual(start);
  // A click on one fixture selects just it.
  await page.mouse.click(p2.x, p2.y);
  await expect(selectedCount).toHaveText('1 selected');
  // Room objects cannot be selected or moved: the click opens no properties panel and a drag
  // from the chair draws a box instead.
  const c = at(chair.x, chair.y);
  await drag(page, c, { x: c.x + 60, y: c.y - 30 });
  await page.waitForTimeout(400);
  expect(byName(await listRoom(), 'Layout chair')).toMatchObject({ x: chair.x, y: chair.y });
  await expect(page.getByTestId('room-panel')).toHaveCount(0);
  // Nudging with the arrow keys does nothing, but says how to move fixtures.
  await page.mouse.click(p2.x, p2.y);
  await wrap.focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    page.getByRole('status').filter({ hasText: 'Turn on Edit layout to move fixtures' }).first(),
  ).toBeVisible();
  await page.waitForTimeout(400);
  expect(await positions()).toEqual(start);
  // No arrange tools outside the mode, and no Unplaced drawer.
  await expect(page.getByRole('button', { name: 'Align left' })).toHaveCount(0);
  await expect(page.getByLabel('Unplaced fixtures')).toHaveCount(0);

  // ---- Edit layout ------------------------------------------------------------------------
  await layout.click();
  await expect(layout).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('room-palette')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Align left' })).toBeVisible();
  at = await screenOf(canvas);

  // A box drag from empty space selects both PARs and every room object whose centre is in it.
  const box = { minX: -4, maxX: 4, minY: 3.8, maxY: 6.8 };
  const room = await listRoom();
  const inBox = room.filter(
    (o) => o.x >= box.minX && o.x <= box.maxX && o.y >= box.minY && o.y <= box.maxY,
  );
  expect(inBox.map((o) => o.name)).toContain('Layout chair');
  const outside = room.filter((o) => !inBox.includes(o));
  await drag(page, at(box.minX, box.maxY), at(box.maxX, box.minY));
  await expect(selectedCount).toHaveText('2 selected');
  await expect(page.getByTestId('room-panel')).toContainText(`${inBox.length} objects selected`);
  await oneRow('plan-view-label');
  await shots(page, 'layout-edit');

  // Dragging one selected PAR moves both PARs and the room objects, by the same offset.
  const grab = at(start.par1.x, start.par1.y);
  const drop = at(start.par1.x + 1, start.par1.y - 0.5);
  await drag(page, grab, drop);
  await expect.poll(async () => (await positions()).par1.x).not.toBe(start.par1.x);
  const now = await positions();
  const dx = now.par1.x - start.par1.x;
  const dy = now.par1.y - start.par1.y;
  expect(dx).toBeGreaterThan(0.4);
  expect(now.par2.x - start.par2.x).toBeCloseTo(dx, 3);
  expect(now.par2.y - start.par2.y).toBeCloseTo(dy, 3);
  await expect
    .poll(async () => byName(await listRoom(), 'Layout chair')?.x)
    .toBeCloseTo(chair.x + dx, 2);
  const after = await listRoom();
  for (const o of inBox) {
    const moved = after.find((n) => n.id === o.id)!;
    expect(moved.x).toBeCloseTo(o.x + dx, 2);
    expect(moved.y).toBeCloseTo(o.y + dy, 2);
  }
  for (const o of outside) {
    const same = after.find((n) => n.id === o.id)!;
    expect([same.x, same.y]).toEqual([o.x, o.y]);
  }
  // Everything is still selected.
  await expect(selectedCount).toHaveText('2 selected');

  // Undo: the fixtures and the room objects are two history steps, so two Ctrl+Z.
  await wrap.focus();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect.poll(positions).toEqual(start);
  await expect
    .poll(async () => byName(await listRoom(), 'Layout chair')?.x)
    .toBeCloseTo(chair.x, 2);
  for (const o of inBox) {
    await expect
      .poll(async () => (await listRoom()).find((n) => n.id === o.id)?.y)
      .toBeCloseTo(o.y, 2);
  }

  // Leave the mode: dragging a fixture selects again and moves nothing.
  await layout.click();
  await expect(layout).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('room-palette')).toHaveCount(0);
  at = await screenOf(canvas);
  const back = at(start.par1.x, start.par1.y);
  await drag(page, back, { x: back.x + 90, y: back.y + 50 });
  await page.waitForTimeout(500);
  expect(await positions()).toEqual(start);

  // The old lock setting is ignored: a reload with it set changes nothing.
  await page.evaluate(() => window.localStorage.setItem('beacon.planLocked', '1'));
  await page.reload();
  await expect(page.getByTestId('plan-canvas')).toHaveAttribute('data-view', /.+/);
  await expect(page.getByTestId('plan-lock-toggle')).toHaveCount(0);
  await expect(page.getByTestId('plan-layout-toggle')).toBeEnabled();
  await page.evaluate(() => window.localStorage.removeItem('beacon.planLocked'));

  // Leave nothing behind for the specs after this one (the selection is shared with the server).
  await page.getByTestId('plan-canvas-wrap').focus();
  await page.keyboard.press('Escape');
  await admin.rawCommand('room.delete', { ids: [chair.id] });
});

test('the view label follows what is being edited', async ({ page }) => {
  test.setTimeout(180_000);
  await page.setViewportSize(DESKTOP);
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^3D Visualizer/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, '3D Visualizer', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  await cuelistTab(page, 'Worship Set').click();

  const label = page.getByTestId('plan-view-label');
  const label3d = page.getByTestId('viz-view-label');
  const fixtures = await listFixtures();
  const look = (id: string) => page.locator(`li[data-fixture-id="${id}"]`);
  const row = (n: string) =>
    page.locator(`[role="row"][data-number="${n}"]`).getByRole('gridcell').first();

  // The Live tab: on stage.
  await cuelistTab(page, 'Live').click();
  await expect(label).toHaveText('On stage');
  await expect(label).toHaveAttribute('data-state', 'stage');
  await expect(label3d).toHaveText('On stage');
  await expect(page.getByRole('button', { name: 'Preview', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Merge with live' })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Show Live values' })).toHaveCount(0);
  await expect(look(fixtures[0]!.id)).toHaveAttribute('data-lit', 'false');
  await shots(page, 'view-stage');

  // A selected cue: not on stage, and the plan shows the cue's look.
  await cuelistTab(page, 'Worship Set').click();
  await row('2').click();
  await expect(label).toHaveText('Cue 2 Song · Worship Set — not on stage');
  await expect(label).toHaveAttribute('data-state', 'cue');
  await expect(label3d).toHaveText('Cue 2 Song · Worship Set — not on stage');
  await expect(look(fixtures[0]!.id)).toHaveAttribute('data-lit', 'true');
  await expect(look(fixtures[0]!.id)).toHaveAttribute('data-color', '#ff0000');
  await shots(page, 'view-cue');

  // Back to the Live tab: the look is the output again.
  await cuelistTab(page, 'Live').click();
  await expect(label).toHaveText('On stage');
  await expect(look(fixtures[0]!.id)).toHaveAttribute('data-lit', 'false');

  // Blind: the output with the blind values on top, labelled in the warning color.
  await admin.rawCommand('programmer.setMode', { mode: 'blind' });
  await expect(label).toHaveAttribute('data-state', 'blind');
  await expect(label).toHaveText('Blind edits — not on stage');
  await shots(page, 'view-blind');
  await admin.rawCommand('programmer.setMode', { mode: 'live' });
  await expect(label).toHaveAttribute('data-state', 'stage');
});
