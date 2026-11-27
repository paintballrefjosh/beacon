import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { dockTab } from './dock.js';
import { setTheme } from './menu.js';

/**
 * Room objects (set pieces): place a riser, a truss and two named people in the 2D plan's Room
 * mode, move and rotate them, undo, see them in 3D, check a read-only user cannot change them and
 * that fixtures stay selectable on top of them.
 *
 * Runs on its own server (RealEngine, for WebGL) on E2E_PORT + 14. With E2E_SHOTS set a small
 * worship stage is seeded and photographed at 1366x768 in dark and light (2D edit, 2D, 3D).
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 14;
const BASE = `http://127.0.0.1:${PORT}`;
const DESKTOP = { width: 1366, height: 768 };

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-room-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new RealEngine(),
  });
  await server.app.ready();
  const pin = (secret: string) => ({ kind: 'pin' as const, secret });
  await server.services.auth.bootstrapAdmin({ name: 'Admin', credential: pin('1234') });
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: pin('2468'),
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

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/room-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/?vizDebug#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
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
    heightM: z.number(),
    rotationDeg: z.number(),
    elevationM: z.number().optional(),
    order: z.number(),
    locked: z.boolean(),
  }),
);
const idList = z.array(z.object({ id: z.string(), name: z.string(), number: z.number() }));

interface VizDebug {
  roomObjects(): { objects: number; meshes: number; labels: number; triangles: number };
  state(): { mode: string; fixtures: number };
  renderNow(): void;
}
type VizWindow = Window & { __beaconViz?: VizDebug };

const uid = () => crypto.randomUUID();

/** A venue and show with a PAR profile; returns the admin client and the profile. */
async function seedShow(name: string) {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: `${name} hall` })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', { name, venueId: venue.id })) as {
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
  return { admin, profile };
}

const listEverything = (admin: BeaconClient) =>
  admin.request('GET', '/room-objects', { schema: roomSchema });

/** The objects a user made: without the stage and its two captions every venue starts with. */
const listRoom = async (admin: BeaconClient) =>
  (await listEverything(admin)).filter(
    (o) => o.type !== 'stage' && !(o.type === 'label' && ['UPSTAGE', 'AUDIENCE'].includes(o.name)),
  );

/** Where world meters are on the screen, from the view the plan publishes on its canvas. */
async function screenOf(canvas: Locator) {
  // Panels open and close beside the plan and it refits: wait until view and size hold still.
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

async function openPlan(page: Page, viz = false): Promise<Locator> {
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  if (viz) {
    await addPanel(page, /^3D Visualizer/);
    await split(page, '3D Visualizer', '2D Plan', 'right');
    await dockTab(page, '2D Plan').first().click();
  }
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  return canvas;
}

test('Edit layout: place, name, move, rotate and undo; 3D shows them; fixtures stay on top', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize(DESKTOP);
  const { admin, profile } = await seedShow('Room objects');
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 2,
    name: 'Par {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -1, y: 4.5, z: 5 },
    spacing: { x: 2, y: 0, z: 0 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  expect(fixtures).toHaveLength(2);
  expect(await listRoom(admin)).toEqual([]);

  await signIn(page, 'Admin', '1234');
  const canvas = await openPlan(page, true);
  const toggle = page.getByTestId('plan-layout-toggle');
  await expect(toggle).toBeVisible();
  await expect(page.getByTestId('room-palette')).toHaveCount(0);
  await toggle.click();
  await expect(page.getByTestId('room-palette')).toBeVisible();
  await expect(page.getByTestId('room-panel')).toBeVisible();

  // A riser: drag a rectangle from (-3, 3) to (3, 6).
  let at = await screenOf(canvas);
  await page.getByTestId('room-tool-rectangle').click();
  const a = at(-3, 3);
  const b = at(3, 6);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 });
  await page.mouse.move(b.x, b.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await listRoom(admin)).length).toBe(1);
  const riser = (await listRoom(admin))[0]!;
  expect(riser.type).toBe('rectangle');
  expect(riser.widthM).toBeGreaterThan(5.5);
  expect(riser.widthM).toBeLessThan(6.5);
  expect(riser.depthM).toBeGreaterThan(2.5);
  // The tool returns to Select after one placement.
  await expect(page.getByTestId('room-tool-select')).toHaveAttribute('aria-pressed', 'true');

  // A truss: drag along its length at y = 1.5.
  await page.getByTestId('room-tool-truss').click();
  at = await screenOf(canvas);
  const t0 = at(-4, 1.5);
  const t1 = at(4, 1.5);
  await page.mouse.move(t0.x, t0.y);
  await page.mouse.down();
  await page.mouse.move(t1.x, t1.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await listRoom(admin)).length).toBe(2);
  const truss = (await listRoom(admin)).find((o) => o.type === 'truss')!;
  expect(truss.widthM).toBeGreaterThan(7);
  expect(truss.elevationM).toBeGreaterThan(0);

  // Two named people: click to place, the name field takes focus and is typed over.
  for (const [i, name] of ['Vocal 1', 'Vocal 2'].entries()) {
    await page.getByTestId('room-tool-person').click();
    at = await screenOf(canvas);
    const p = at(-1 + i * 2, 2.5);
    await page.mouse.click(p.x, p.y);
    const field = page.getByRole('textbox', { name: 'Name' });
    await expect(field).toBeFocused();
    await field.fill(name);
    await field.press('Enter');
    await expect.poll(async () => (await listRoom(admin)).map((o) => o.name)).toContain(name);
  }
  const all = await listRoom(admin);
  expect(all.map((o) => o.type).sort()).toEqual(['person', 'person', 'rectangle', 'truss']);
  await shot(page, 'edit-flow');

  // Move: select Vocal 1 and drag it 1.5 m upstage-right.
  const vocal = all.find((o) => o.name === 'Vocal 1')!;
  at = await screenOf(canvas);
  const from = at(vocal.x, vocal.y);
  const to = at(vocal.x + 1.5, vocal.y + 1);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 8 });
  await page.mouse.up();
  await expect
    .poll(async () => (await listRoom(admin)).find((o) => o.id === vocal.id)?.x)
    .toBeCloseTo(vocal.x + 1.5, 1);

  // Rotate with the panel's rotation field.
  const rotation = page.getByRole('textbox', { name: /^Rotation/ });
  await rotation.fill('45');
  await rotation.press('Enter');
  await expect
    .poll(async () => (await listRoom(admin)).find((o) => o.id === vocal.id)?.rotationDeg)
    .toBe(45);

  // Undo takes the rotation back, then the move; the plan follows.
  await canvas.focus();
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect
    .poll(async () => (await listRoom(admin)).find((o) => o.id === vocal.id)?.rotationDeg)
    .toBe(0);
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect
    .poll(async () => (await listRoom(admin)).find((o) => o.id === vocal.id)?.x)
    .toBeCloseTo(vocal.x, 1);

  // Names show on the plan and as labels in the 3D scene.
  const roomDebug = () =>
    page.evaluate(() => (window as VizWindow).__beaconViz?.roomObjects() ?? null);
  // The seeded stage and its two captions count too.
  await expect.poll(roomDebug).toMatchObject({ objects: 7 });
  expect((await roomDebug())!.labels).toBeGreaterThanOrEqual(2);
  expect((await roomDebug())!.meshes).toBeGreaterThanOrEqual(5);

  // Locking: a locked object does not move.
  at = await screenOf(canvas);
  const lockedStart = at(riser.x + 2.2, riser.y + 1);
  await page.mouse.click(lockedStart.x, lockedStart.y);
  await page.getByRole('checkbox', { name: 'Locked' }).click();
  await expect
    .poll(async () => (await listRoom(admin)).find((o) => o.id === riser.id)?.locked)
    .toBe(true);
  const grab = at(riser.x - 2, riser.y - 0.8);
  const drop = at(riser.x - 2, riser.y + 1.5);
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(drop.x, drop.y, { steps: 6 });
  await page.mouse.up();
  expect((await listRoom(admin)).find((o) => o.id === riser.id)?.y).toBeCloseTo(riser.y, 2);
  await page.getByRole('checkbox', { name: 'Locked' }).click();

  // Right-click: rename through the menu.
  at = await screenOf(canvas);
  const menuAt = at(vocal.x, vocal.y);
  await page.mouse.click(menuAt.x, menuAt.y, { button: 'right' });
  await expect(page.getByRole('menu', { name: 'Room object' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect.poll(async () => (await listRoom(admin)).length).toBe(5);
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect.poll(async () => (await listRoom(admin)).length).toBe(4);

  // Fixtures stay on top: with Edit layout off a click on a PAR over the riser selects the PAR.
  await toggle.click();
  await expect(page.getByTestId('room-palette')).toHaveCount(0);
  at = await screenOf(canvas);
  const par = at(-1, 4.5);
  await page.mouse.click(par.x, par.y);
  await expect(page.getByText('1 selected').first()).toBeVisible();
  // Clicking the bare riser in normal mode changes nothing about the room.
  const before = JSON.stringify(await listRoom(admin));
  const bare = at(2.5, 5.5);
  await page.mouse.click(bare.x, bare.y);
  expect(JSON.stringify(await listRoom(admin))).toBe(before);
  // Back in Edit layout a click on the PAR selects the fixture alone (the room selection is
  // cleared), and the room panel stays for the next object.
  await toggle.click();
  at = await screenOf(canvas);
  const parNow = at(-1, 4.5);
  await page.mouse.click(parNow.x, parNow.y);
  await expect(page.getByText('1 selected').first()).toBeVisible();
  await expect(page.getByTestId('room-panel')).toBeVisible();
});

test('a read-only user sees room objects in the plan but cannot change them', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const before = await listRoom(admin);
  expect(before.length).toBe(4);

  const sarah = new BeaconClient({ baseUrl: BASE });
  await sarah.login({ name: 'Sarah', pin: '2468' });
  expect(await listRoom(sarah)).toHaveLength(4);
  await expect(
    sarah.rawCommand('room.create', {
      objects: [{ type: 'chair', x: 0, y: 0, widthM: 0.45, depthM: 0.45, heightM: 0.9 }],
    }),
  ).rejects.toThrow();
  await expect(
    sarah.rawCommand('room.move', { moves: [{ id: before[0]!.id, x: 9 }] }),
  ).rejects.toThrow();
  await expect(sarah.rawCommand('room.delete', { ids: [before[0]!.id] })).rejects.toThrow();
  expect(await listRoom(admin)).toEqual(before);

  await signIn(page, 'Sarah', '2468');
  const canvas = await openPlan(page);
  // No Edit layout button: the plan shows the objects but there is nothing to edit them with.
  await expect(page.getByTestId('plan-layout-toggle')).toHaveCount(0);
  await expect(page.getByTestId('room-palette')).toHaveCount(0);
  const at = await screenOf(canvas);
  const p = at(0, 4.5);
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(p.x + 80, p.y + 40, { steps: 6 });
  await page.mouse.up();
  expect(await listRoom(admin)).toEqual(before);
});

// ---- Screenshots: a small worship stage ---------------------------------------------------

test('worship stage screenshots', async ({ page }) => {
  test.skip(!SHOTS, 'screenshots only with E2E_SHOTS');
  test.setTimeout(240_000);
  await page.setViewportSize(DESKTOP);
  const { admin, profile } = await seedShow('Sunday stage');
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 5,
    name: 'Front {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -4, y: 2, z: 5.5 },
    spacing: { x: 2, y: 0, z: 0 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  await admin.rawCommand('programmer.setAttribute', {
    fixtureIds: fixtures.map((f) => f.id),
    attribute: 'Dimmer',
    value: { kind: 'raw', value: 1 },
  });
  await admin.rawCommand('programmer.setAttribute', {
    fixtureIds: fixtures.map((f) => f.id),
    attribute: 'ColorAdd_B',
    value: { kind: 'raw', value: 1 },
  });
  const o = (type: string, extra: Record<string, unknown>) => ({
    type,
    widthM: 1,
    depthM: 1,
    heightM: 1,
    ...extra,
  });
  await admin.rawCommand('room.create', {
    objects: [
      o('rectangle', { name: 'Drum riser', x: 0, y: 6.8, widthM: 4, depthM: 2.6, heightM: 0.4 }),
      o('drum-kit', { x: 0, y: 6.9, widthM: 2, depthM: 1.8, heightM: 1.1, elevationM: 0.4 }),
      o('piano', {
        name: 'Piano',
        x: -5,
        y: 4.2,
        widthM: 1.5,
        depthM: 2,
        heightM: 1,
        rotationDeg: 15,
      }),
      o('person', { name: 'Vocal 1', x: -1.4, y: 3.2, widthM: 0.5, depthM: 0.4, heightM: 1.75 }),
      o('person', { name: 'Vocal 2', x: 0, y: 3.2, widthM: 0.5, depthM: 0.4, heightM: 1.75 }),
      o('person', { name: 'Vocal 3', x: 1.4, y: 3.2, widthM: 0.5, depthM: 0.4, heightM: 1.75 }),
      o('person', {
        name: 'Electric guitar',
        x: -3.4,
        y: 4,
        widthM: 0.5,
        depthM: 0.4,
        heightM: 1.75,
      }),
      o('person', {
        name: 'Acoustic guitar',
        x: 3.4,
        y: 4,
        widthM: 0.5,
        depthM: 0.4,
        heightM: 1.75,
      }),
      o('truss', {
        name: 'Front truss',
        x: 0,
        y: 2,
        widthM: 10,
        depthM: 0.3,
        heightM: 0.3,
        elevationM: 5.2,
      }),
      o('chair-row', {
        x: 0,
        y: -2.5,
        widthM: 6.6,
        depthM: 0.5,
        heightM: 0.9,
        count: 12,
        spacingM: 0.55,
      }),
      o('chair-row', {
        x: 0,
        y: -3.4,
        widthM: 6.6,
        depthM: 0.5,
        heightM: 0.9,
        count: 12,
        spacingM: 0.55,
      }),
      o('screen', {
        name: 'Screen',
        x: 0,
        y: 9.4,
        widthM: 6,
        depthM: 0.1,
        heightM: 2.6,
        elevationM: 0.6,
      }),
    ],
  });

  await signIn(page, 'Admin', '1234');
  const canvas = await openPlan(page);
  await page.getByTestId('plan-layout-toggle').click();
  await expect(page.getByTestId('room-palette')).toBeVisible();
  await expect.poll(async () => (await listRoom(admin)).length).toBe(12);
  await page.waitForTimeout(600);
  // Select a person so the handles and the panel show.
  const at = await screenOf(canvas);
  const v = at(0, 3.2);
  await page.mouse.click(v.x, v.y);
  await page.waitForTimeout(300);
  for (const theme of ['Dark', 'Light'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(400);
    await shot(page, `${theme.toLowerCase()}-2d-edit`);
  }
  await page.getByTestId('plan-layout-toggle').click();
  for (const theme of ['Dark', 'Light'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(400);
    await shot(page, `${theme.toLowerCase()}-2d`);
  }
  // 3D alone, big.
  await closeAllPanels(page);
  await addPanel(page, /^3D Visualizer/);
  await expect(page.getByTestId('visualizer3d')).toHaveAttribute('data-ready', 'true');
  await expect
    .poll(() => page.evaluate(() => (window as VizWindow).__beaconViz?.roomObjects().objects ?? 0))
    .toBe(15);
  for (const theme of ['Dark', 'Light'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(800);
    await shot(page, `${theme.toLowerCase()}-3d`);
  }
  await page.getByRole('button', { name: 'Top', exact: true }).click();
  for (const theme of ['Dark', 'Light'] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(1200);
    await shot(page, `${theme.toLowerCase()}-3d-top`);
  }
  await setTheme(page, 'Dark');
});
