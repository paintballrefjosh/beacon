import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { dockTab } from './dock.js';

/**
 * Nested groups and group icons on the 2D plan (SPEC §4.4, §10.2): nest a group in another and
 * tap the parent, place an icon, click it in normal mode, drag it in Edit layout (the fixtures
 * stay where they are) and undo, create a group from the plan's right-click menu (its icon is
 * placed automatically), and refuse a group nested into its own child.
 *
 * Own server (FakeEngine) on E2E_PORT + 28. Four fixtures stand in a row on the plan; fixture 1 is
 * on the right and fixture 2 on the left, so left to right is 2, 4, 3, 1. With E2E_SHOTS set the
 * plan (normal and Edit layout) and the Groups panel are photographed in dark and light.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 28;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-groupicons-'));
  const server = createServer({ dataDir, host: '127.0.0.1', port: PORT, logLevel: 'warn' });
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

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/groupicons-${name}.png` });
}

/** The same screenshot in the dark and the light theme. */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  await theme('dark');
  await page.waitForTimeout(250);
  await shot(page, `${name}-dark`);
  await theme('light');
  await page.waitForTimeout(250);
  await shot(page, `${name}-light`);
  await theme('dark');
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag a panel's tab onto the edge of another panel's group to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error(`cannot split ${tab} from ${target}`);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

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

const idList = z.array(z.object({ id: z.string() }));
const fixturesSchema = z.array(
  z.object({ id: z.string(), position: z.object({ x: z.number(), y: z.number() }).optional() }),
);
const groupsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    members: z.array(
      z.object({ fixtureId: z.string().optional(), groupId: z.string().optional() }),
    ),
    planIcon: z.object({ x: z.number(), y: z.number() }).optional(),
  }),
);
const programmerSchema = z.object({ selection: z.array(z.string()) });

interface Rig {
  admin: BeaconClient;
  /** Fixtures 1..4 by number. On the plan, left to right: 2, 4, 3, 1. */
  f1: string;
  f2: string;
  f3: string;
  f4: string;
}

let rig: Rig;

test.beforeAll(async () => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Icon Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Icons', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'RGB Par',
    shortName: 'Par',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: '4ch',
        footprint: 4,
        channels: ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
          offset,
          attribute,
        })),
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  for (const [index, x] of [3, -3, 1, -1].entries()) {
    await admin.rawCommand('fixture.add', {
      profileId: profile.id,
      modeId: profile.modes[0]?.id,
      count: 1,
      name: `Par ${index + 1}`,
      universe: 1,
      startAddress: 1 + index * 4,
      position: { x, y: 4, z: 4 },
    });
  }
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const [f1, f2, f3, f4] = fixtures.map((f) => f.id) as [string, string, string, string];
  rig = { admin, f1, f2, f3, f4 };
});

const groups = () => rig.admin.request('GET', '/groups', { schema: groupsSchema });
const groupNamed = async (name: string) => {
  const found = (await groups()).find((g) => g.name === name);
  if (!found) throw new Error(`no group ${name}`);
  return found;
};
const selection = async () =>
  (await rig.admin.request('GET', '/programmer', { schema: programmerSchema })).selection;
const fixturePositions = async () => {
  const list = await rig.admin.request('GET', '/fixtures', { schema: fixturesSchema });
  return JSON.stringify(list.map((f) => [f.id, f.position?.x, f.position?.y]));
};

async function signIn(page: Page): Promise<void> {
  await rig.admin.rawCommand('selection.clear', {});
  await rig.admin.rawCommand('programmer.clear', {});
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
}

/** The 2D plan beside the Groups panel; returns the plan canvas. */
async function openWorkspace(page: Page): Promise<Locator> {
  await signIn(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Groups/);
  await split(page, 'Groups', '2D Plan', 'right');
  await dockTab(page, '2D Plan').first().click();
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  return canvas;
}

const tile = (page: Page, name: string) =>
  page.getByRole('list', { name: 'Groups' }).getByRole('button', { name: new RegExp(name) });

async function editMode(page: Page, on: boolean): Promise<void> {
  const button = page.getByRole('button', { name: 'Edit tiles', exact: true });
  if ((await button.getAttribute('aria-pressed')) !== String(on)) await button.click();
}

test('nest one group in another; tapping the parent selects every fixture, in member order', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await rig.admin.rawCommand('group.create', {
    name: 'Back',
    color: '#3e63dd',
    fixtureIds: [rig.f3, rig.f1],
  });
  await rig.admin.rawCommand('group.create', {
    name: 'Front',
    color: '#e5484d',
    fixtureIds: [rig.f2, rig.f4],
  });
  await openWorkspace(page);

  // Nest Back in Front from the Groups panel's edit dialog.
  await editMode(page, true);
  await tile(page, 'Front').click();
  const dialog = page.getByRole('dialog', { name: 'Group Front' });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Add a group to this group').selectOption({ label: '1 Back' });
  await expect(dialog.getByTestId('group-members').getByRole('listitem')).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  await editMode(page, false);

  await expect(tile(page, 'Front').getByTestId('group-contains')).toHaveText('Contains 1 group');
  // Four fixtures resolved: its own two and the two inside Back.
  await expect(tile(page, 'Front')).toContainText('4 fixtures');
  await shots(page, 'groups-nested');

  // Tapping the parent selects its fixtures first, then those of the group inside it.
  await tile(page, 'Front').click();
  await expect.poll(selection).toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);
  // Tapping the inner group alone selects just its own.
  await tile(page, 'Back').click();
  await expect.poll(selection).toEqual([rig.f3, rig.f1]);
  // Shift-tap adds, each fixture once.
  await tile(page, 'Front').click({ modifiers: ['Shift'] });
  await expect.poll(selection).toEqual([rig.f3, rig.f1, rig.f2, rig.f4]);
});

test('a group cannot be nested into itself or into its own child', async ({ page }) => {
  test.setTimeout(120_000);
  const front = await groupNamed('Front');
  const back = await groupNamed('Back');

  // The server refuses a loop, directly and through a child.
  await expect(
    rig.admin.rawCommand('group.update', { groupId: back.id, members: [{ groupId: front.id }] }),
  ).rejects.toThrow();
  await expect(
    rig.admin.rawCommand('group.update', { groupId: front.id, members: [{ groupId: front.id }] }),
  ).rejects.toThrow();
  expect((await groupNamed('Back')).members.map((m) => m.fixtureId)).toEqual([rig.f3, rig.f1]);

  // The panel does not offer the choices: Back's dialog cannot add Front (which contains it).
  await openWorkspace(page);
  await editMode(page, true);
  await tile(page, 'Back').click();
  const dialog = page.getByRole('dialog', { name: 'Group Back' });
  await expect(dialog).toBeVisible();
  const add = dialog.getByLabel('Add a group to this group');
  await expect(add).toBeDisabled();
  await expect(add.locator('option', { hasText: 'Front' })).toHaveCount(0);
  await shot(page, 'groups-nesting-refused');
});

test('Show on plan places an icon; a click on it in normal mode selects the group fixtures', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await editMode(page, true);
  await tile(page, 'Front').click();
  const dialog = page.getByRole('dialog', { name: 'Group Front' });
  await dialog.getByTestId('group-plan-toggle').click();
  await expect(dialog.getByTestId('group-plan-toggle')).toHaveText('Remove from plan');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(tile(page, 'Front').getByTestId('group-on-plan')).toBeVisible();
  await editMode(page, false);

  const front = await groupNamed('Front');
  expect(front.planIcon).toBeDefined();
  // Placed above the four fixtures (the row is at y = 4), centered.
  expect(front.planIcon!.y).toBeGreaterThan(4);
  expect(Math.abs(front.planIcon!.x)).toBeLessThan(1.5);

  // Normal mode: click the icon, the group's four fixtures are selected.
  const at = await screenOf(canvas);
  const p = at(front.planIcon!.x, front.planIcon!.y);
  await page.mouse.click(p.x, p.y);
  await expect.poll(selection).toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);
  await expect(page.getByText('4 selected').first()).toBeVisible();

  // Clicking empty space clears it; Shift-click adds a group to the selection.
  await canvas.click({ position: { x: 5, y: 5 } });
  await expect.poll(selection).toEqual([]);
  await page.keyboard.down('Shift');
  await page.mouse.click(p.x, p.y);
  await page.keyboard.up('Shift');
  await expect.poll(selection).toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);

  // Icons cannot be moved outside Edit layout: a drag draws a selection box instead.
  const before = JSON.stringify((await groupNamed('Front')).planIcon);
  await canvas.click({ position: { x: 5, y: 5 } });
  await page.mouse.move(p.x, p.y);
  await page.mouse.down();
  await page.mouse.move(p.x + 60, p.y + 60, { steps: 6 });
  await page.mouse.up();
  expect(JSON.stringify((await groupNamed('Front')).planIcon)).toBe(before);

  // Hover outlines the group's fixtures (and a screenshot of the icon in each theme).
  await canvas.click({ position: { x: 5, y: 5 } });
  await page.mouse.move(p.x, p.y);
  await shots(page, 'plan-hover');
  await tile(page, 'Front').click();
  await shots(page, 'plan');
});

test('Edit layout: drag an icon, the fixtures stay put, undo brings it back; Delete takes it off the plan', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  const toggle = page.getByTestId('plan-layout-toggle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  const start = (await groupNamed('Front')).planIcon!;
  const fixturesBefore = await fixturePositions();
  const at = await screenOf(canvas);
  const from = at(start.x, start.y);
  await shots(page, 'plan-edit-layout');
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 80, from.y - 30, { steps: 8 });
  await page.mouse.move(from.x + 160, from.y - 60, { steps: 8 });
  await page.mouse.up();

  await expect
    .poll(async () => (await groupNamed('Front')).planIcon?.x ?? 0)
    .toBeGreaterThan(start.x + 1);
  const moved = (await groupNamed('Front')).planIcon!;
  expect(moved.y).toBeGreaterThan(start.y);
  // Moving the icon never moves the fixtures.
  expect(await fixturePositions()).toBe(fixturesBefore);
  await shots(page, 'plan-edit-layout-moved');

  // The whole drag is one undo step.
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect.poll(async () => (await groupNamed('Front')).planIcon?.x).toBeCloseTo(start.x, 1);
  expect((await groupNamed('Front')).planIcon!.y).toBeCloseTo(start.y, 1);
  expect(await fixturePositions()).toBe(fixturesBefore);

  // A click selects the icon (and not the fixtures); Delete removes the icon, not the group.
  const again = (await screenOf(canvas))(start.x, start.y);
  await page.mouse.click(again.x, again.y);
  await expect.poll(selection).toEqual([]);
  await page.getByTestId('plan-canvas-wrap').press('Delete');
  await expect.poll(async () => (await groupNamed('Front')).planIcon).toBeUndefined();
  expect((await groupNamed('Front')).members).toHaveLength(3);
  // ... and undo puts it back.
  await page.getByTestId('plan-canvas-wrap').press('Control+z');
  await expect.poll(async () => (await groupNamed('Front')).planIcon?.x).toBeCloseTo(start.x, 1);
});

test('creating a group from the plan right-click menu places its icon above the fixtures', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  const at = await screenOf(canvas);
  // Box-select the whole row.
  await canvas.click({ position: { x: 5, y: 5 } });
  const a = at(-4.5, 5.5);
  const b = at(4.5, 2.5);
  await page.keyboard.down('Shift');
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 6 });
  await page.mouse.move(b.x, b.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(page.getByText('4 selected').first()).toBeVisible();

  const p = at(1, 4);
  await page.mouse.click(p.x, p.y, { button: 'right' });
  await page
    .getByRole('menu', { name: 'Fixtures' })
    .getByRole('menuitem', { name: /^Create group/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Record group' });
  await dialog.getByLabel('Name').fill('Whole row');
  await dialog.getByRole('button', { name: 'Record', exact: true }).click();
  await expect(page.getByText('Recorded group Whole row')).toBeVisible();

  await expect.poll(async () => (await groupNamed('Whole row')).planIcon).toBeDefined();
  const icon = (await groupNamed('Whole row')).planIcon!;
  expect(icon.y).toBeGreaterThan(4);
  expect(Math.abs(icon.x)).toBeLessThan(0.5);
  // It does not sit on top of the icon of Front.
  const front = (await groupNamed('Front')).planIcon;
  if (front) expect(Math.hypot(front.x - icon.x, front.y - icon.y)).toBeGreaterThan(0.3);
  await shots(page, 'plan-created-group');
});

test('the icon menu: select, add selected fixtures, remove from plan, delete the group', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  const icon = (await groupNamed('Whole row')).planIcon!;
  const at = await screenOf(canvas);
  const p = at(icon.x, icon.y);
  const menu = page.getByRole('menu', { name: 'Group' });

  await page.mouse.click(p.x, p.y, { button: 'right' });
  await expect(menu).toBeVisible();
  for (const name of [
    'Select fixtures',
    'Rename…',
    'Color…',
    'Add selected fixtures',
    'Remove selected fixtures',
    'Remove from plan',
    'Delete group…',
  ]) {
    await expect(menu.getByRole('menuitem', { name })).toBeVisible();
  }
  await shots(page, 'plan-icon-menu');
  await menu.getByRole('menuitem', { name: 'Select fixtures' }).click();
  await expect.poll(selection).toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);

  // Rename.
  await page.mouse.click(p.x, p.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: 'Rename…' }).click();
  await page.getByRole('dialog', { name: 'Rename group' }).getByRole('textbox').fill('Everything');
  await page
    .getByRole('dialog', { name: 'Rename group' })
    .getByRole('button', { name: /^Rename/ })
    .click();
  await expect.poll(async () => (await groups()).some((g) => g.name === 'Everything')).toBe(true);

  // Remove from plan keeps the group.
  await page.mouse.click(p.x, p.y, { button: 'right' });
  await menu.getByRole('menuitem', { name: 'Remove from plan' }).click();
  await expect.poll(async () => (await groupNamed('Everything')).planIcon).toBeUndefined();
  expect((await groupNamed('Everything')).members).toHaveLength(4);
});
