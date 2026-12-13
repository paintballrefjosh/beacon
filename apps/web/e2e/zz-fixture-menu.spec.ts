import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * The right-click menu of selected fixtures (SPEC §10.2): in the 2D plan and in a fixture list.
 * Right-click selects an unselected fixture first; Copy settings / Paste / Paste special, Release,
 * Home, Create group (in box-select order) and the Select tools, in a real browser against the
 * real server. Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 17. Four fixtures stand in a row on the plan; fixture 1
 * is on the right and fixture 2 on the left, so left to right is 2, 4, 3, 1.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 17;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-fixturemenu-'));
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

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/fixturemenu-${name}.png` });
}

/** The same screenshot in the dark and the light theme (switched on the page, menu stays open). */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  await theme('dark');
  await shot(page, `${name}-dark`);
  await theme('light');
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

const raw = (value: number) => ({ kind: 'raw', value });
const color = (r: number, g: number, b: number) => ({
  kind: 'color',
  color: { r, g, b, whiteBoost: false },
});
const WHITE = color(1, 1, 1);
const RED = color(1, 0, 0);
/** Red as a cue stores a color set from the UI: the RGB par's channel values (SPEC §4.5). */
const RED_CHANNELS = { ColorAdd_R: raw(1), ColorAdd_G: raw(0), ColorAdd_B: raw(0) };

const idList = z.array(z.object({ id: z.string() }));
const values = z.record(z.string(), z.record(z.string(), z.unknown()));
const cuelistSchema = z.object({
  id: z.string(),
  cues: z.array(z.object({ id: z.string(), number: z.string(), values })),
});
const programmerSchema = z.object({
  selection: z.array(z.string()),
  values,
});
const groupsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    members: z.array(z.object({ fixtureId: z.string().optional() })),
    planIcon: z.object({ x: z.number(), y: z.number() }).optional(),
  }),
);

interface Rig {
  admin: BeaconClient;
  /** Fixtures 1..4 by number. On the plan, left to right: 2, 4, 3, 1. */
  f1: string;
  f2: string;
  f3: string;
  f4: string;
  listId: string;
}

let rig: Rig;

test.beforeAll(async () => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Menu Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Menu', venueId: venue.id })) as {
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
  // Fixture 1 is on the right, 2 on the left, 3 right of the middle, 4 left of it.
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
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Intro',
    values: {
      [f1]: { Dimmer: raw(1), Color: RED },
      [f2]: { Dimmer: raw(0.7), Color: WHITE },
    },
  });
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '2',
    name: 'Song',
    values: { [f1]: { Dimmer: raw(0.2), Color: WHITE } },
  });
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '3',
    name: 'Bridge',
    values: { [f2]: { Dimmer: raw(0.3), Color: WHITE } },
  });
  rig = { admin, f1, f2, f3, f4, listId: list.id };
});

const cueOf = async (number: string) => {
  const current = await rig.admin.request('GET', `/cuelists/${rig.listId}`, {
    schema: cuelistSchema,
  });
  const cue = current.cues.find((c) => c.number === number);
  if (!cue) throw new Error(`no cue ${number}`);
  return cue;
};
const programmer = () => rig.admin.request('GET', '/programmer', { schema: programmerSchema });

async function signIn(page: Page): Promise<void> {
  // The selection and Live live on the server: start every test with neither.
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

/** The 2D plan beside the Cuelists panel; returns the plan canvas. */
async function openWorkspace(page: Page): Promise<Locator> {
  await signIn(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  // Fixture Controls shows what the programmer edits ("→ Cue 1" or "→ Live").
  await addPanel(page, /^Fixture Controls/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  await cuelistTab(page, 'Worship Set').click();
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  return canvas;
}

const row = (page: Page, n: string) => page.locator(`[role="row"][data-number="${n}"]`);
const menuOf = (page: Page) => page.getByRole('menu', { name: 'Fixtures' });
const menuItem = (page: Page, name: RegExp | string) =>
  menuOf(page).getByRole('menuitem', { name });

/** Right-click a fixture (world position) on the plan. */
async function rightClickFixture(page: Page, canvas: Locator, x: number): Promise<void> {
  const at = await screenOf(canvas);
  const p = at(x, 4);
  await page.mouse.click(p.x, p.y, { button: 'right' });
}

async function clickFixture(page: Page, canvas: Locator, x: number): Promise<void> {
  const at = await screenOf(canvas);
  const p = at(x, 4);
  await page.mouse.click(p.x, p.y);
}

/** Select fixtures by Shift-dragging a box around the whole row. */
async function boxSelectAll(page: Page, canvas: Locator): Promise<void> {
  const at = await screenOf(canvas);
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
}

test('right-click on an unselected fixture selects it, opens the menu with its count, and Escape closes it', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await canvas.click({ position: { x: 5, y: 5 } });
  await clickFixture(page, canvas, -3);
  await expect(page.getByText('1 selected').first()).toBeVisible();

  // Right-click another fixture: it replaces the selection (like a file manager).
  await rightClickFixture(page, canvas, 3);
  await expect(menuOf(page)).toBeVisible();
  await expect(menuOf(page).getByText('1 fixture')).toBeVisible();
  await expect(page.getByText('1 selected').first()).toBeVisible();
  await expect.poll(async () => (await programmer()).selection).toEqual([rig.f1]);
  await page.keyboard.press('Escape');
  await expect(menuOf(page)).toBeHidden();

  // Right-click a fixture inside the selection keeps all of it, and shows the groups of items.
  await page.getByLabel('2D plan of the stage').press('Control+a');
  await expect(page.getByText('4 selected').first()).toBeVisible();
  await rightClickFixture(page, canvas, 1);
  await expect(menuOf(page).getByText('4 fixtures')).toBeVisible();
  await expect(page.getByText('4 selected').first()).toBeVisible();
  for (const name of [
    /^Copy settings/,
    /^Paste/,
    /^Release/,
    /^Home/,
    /^Highlight/,
    /^Create group/,
    /^Add to group/,
    /^Record preset/,
    /^Select/,
    /^Fixture details/,
  ]) {
    await expect(menuItem(page, name).first()).toBeVisible();
  }
  await shots(page, 'plan');

  // Home opens its submenu: All, Intensity, Color, Position, Beam.
  await menuItem(page, /^Home/).click();
  await expect(page.getByRole('menu', { name: 'Home' })).toBeVisible();
  await shots(page, 'plan-home');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(menuOf(page)).toBeHidden();
});

test('Copy settings then Paste in another cue, from the menu', async ({ page }) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await clickFixture(page, canvas, 3);
  await row(page, '1').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 1');
  await page.waitForTimeout(300);

  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Copy settings/).click();
  await expect(page.getByText(/Copied 1 fixture \(\d+ values\) from Cue 1/)).toBeVisible();

  await row(page, '2').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 2');
  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Paste/)
    .first()
    .click();
  await expect(page.getByText(/Pasted \d+ values into Cue 2/)).toBeVisible();
  await expect.poll(async () => (await cueOf('2')).values[rig.f1]).toMatchObject(RED_CHANNELS);
  expect((await cueOf('2')).values[rig.f1]?.['Dimmer']).toEqual(raw(1));
});

test('Paste special with only Color pastes only the color', async ({ page }) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  // Copy fixture 1 (full, red) from cue 1.
  await clickFixture(page, canvas, 3);
  await row(page, '1').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 1');
  await page.waitForTimeout(300);
  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Copy settings/).click();
  await expect(page.getByText(/Copied 1 fixture \(\d+ values\) from Cue 1/)).toBeVisible();

  // Paste only its color onto fixture 2 in cue 3 (which has Dimmer 0.3 and white).
  await row(page, '3').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 3');
  await rightClickFixture(page, canvas, -3);
  await menuItem(page, /^Paste special/).click();
  const dialog = page.getByRole('dialog', { name: 'Paste Special' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Select none' }).click();
  await dialog.getByRole('checkbox', { name: 'Color' }).check();
  await dialog.getByRole('button', { name: 'Paste', exact: true }).click();
  await expect(page.getByText(/Pasted \d+ values? into Cue 3/)).toBeVisible();
  await expect.poll(async () => (await cueOf('3')).values[rig.f2]).toMatchObject(RED_CHANNELS);
  expect((await cueOf('3')).values[rig.f2]?.['Color']).toBeUndefined();
  // The dimmer stayed as it was, and the copy was not given to the fixture it came from.
  expect((await cueOf('3')).values[rig.f2]?.['Dimmer']).toEqual(raw(0.3));
  expect((await cueOf('3')).values[rig.f1]).toBeUndefined();
});

test('Release in Live takes the selected fixtures values out of Live and leaves the others', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await rig.admin.rawCommand('programmer.setValues', {
    values: { [rig.f1]: { Dimmer: raw(1) }, [rig.f2]: { Dimmer: raw(0.5) } },
  });
  await expect.poll(async () => Object.keys((await programmer()).values).length).toBe(2);
  await cuelistTab(page, 'Live').click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Live');
  await page.waitForTimeout(500);

  await clickFixture(page, canvas, 3);
  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Release/).click();
  await expect(page.getByText('Released 1 fixture from Live')).toBeVisible();
  await expect.poll(async () => Object.keys((await programmer()).values).sort()).toEqual([rig.f2]);
  expect((await programmer()).values[rig.f2]?.['Dimmer']).toEqual(raw(0.5));
});

test('Home, Intensity writes the default dimmer into the cue (one undo step), color goes open white', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await clickFixture(page, canvas, 3);
  await row(page, '1').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 1');
  await page.waitForTimeout(300);
  expect((await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(1));

  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Home/).click();
  await page
    .getByRole('menu', { name: 'Home' })
    .getByRole('menuitem', { name: 'Intensity' })
    .click();
  await expect(page.getByText(/Sent 1 fixture home \(intensity\) in Cue 1/)).toBeVisible();
  await expect.poll(async () => (await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(0));
  // The color was not part of it.
  expect((await cueOf('1')).values[rig.f1]?.['Color']).toEqual(RED);

  // Home, Color: an open white, not the emitters default of black.
  await rightClickFixture(page, canvas, 3);
  await menuItem(page, /^Home/).click();
  await page.getByRole('menu', { name: 'Home' }).getByRole('menuitem', { name: 'Color' }).click();
  // Stored as the fixture's channel values: open white on an RGB par is full R, G and B.
  await expect
    .poll(async () => (await cueOf('1')).values[rig.f1])
    .toMatchObject({ ColorAdd_R: raw(1), ColorAdd_G: raw(1), ColorAdd_B: raw(1) });
  expect((await cueOf('1')).values[rig.f1]?.['Color']).toBeUndefined();
  // One undo step per action: Ctrl+Z brings the red back, a second the dimmer.
  await row(page, '1').getByRole('gridcell').first().click();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await cueOf('1')).values[rig.f1]?.['Color']).toEqual(RED);
  expect((await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(0));
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(1));
});

test('Create group from a box selection keeps the left-to-right order; Select, Odd keeps every other one', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await boxSelectAll(page, canvas);
  // The box gives left to right (fixtures 2, 4, 3, 1), not fixture number order.
  await expect
    .poll(async () => (await programmer()).selection)
    .toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);

  await rightClickFixture(page, canvas, 1);
  await menuItem(page, /^Create group/).click();
  const dialog = page.getByRole('dialog', { name: 'Create group' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Create a group from the 4 selected fixtures.')).toBeVisible();
  await shot(page, 'group-dialog');
  await dialog.getByLabel('Name').fill('Stage left to right');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText('Created group Stage left to right')).toBeVisible();
  const groups = await rig.admin.request('GET', '/groups', { schema: groupsSchema });
  expect(
    groups.find((g) => g.name === 'Stage left to right')?.members.map((m) => m.fixtureId),
  ).toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);

  // Select, Odd: the 1st and 3rd of that order (fixtures 2 and 3).
  await rightClickFixture(page, canvas, 1);
  await menuItem(page, /^Select/).click();
  await page.getByRole('menu', { name: 'Select' }).getByRole('menuitem', { name: 'Odd' }).click();
  await expect(page.getByText('2 selected').first()).toBeVisible();
  await expect.poll(async () => (await programmer()).selection).toEqual([rig.f2, rig.f3]);
});

test('the menu in the fixture lists: the Patch grid and list open it, Same type adds the rest', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await addPanel(page, /^Patch/);

  // Grid view (the default): right-click a fixture's cell.
  const cell = page.locator(`[data-address][data-fixture="${rig.f2}"]`).first();
  await expect(cell).toBeVisible();
  await cell.click({ button: 'right' });
  await expect(menuOf(page)).toBeVisible();
  await expect(menuOf(page).getByText('1 fixture')).toBeVisible();
  await expect.poll(async () => (await programmer()).selection).toEqual([rig.f2]);
  await shots(page, 'list');
  await page.keyboard.press('Escape');
  await expect(menuOf(page)).toBeHidden();

  // List view: right-click a row, then Select, Same type.
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await expect(row(page, '3')).toBeVisible();
  await row(page, '3').click({ button: 'right' });
  await expect(menuOf(page)).toBeVisible();
  await expect(row(page, '3')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => (await programmer()).selection).toEqual([rig.f3]);
  await menuItem(page, /^Select/).click();
  await page
    .getByRole('menu', { name: 'Select' })
    .getByRole('menuitem', { name: 'Same type' })
    .click();
  await expect(menuOf(page)).toBeHidden();
  await expect.poll(async () => (await programmer()).selection.length).toBe(4);
  expect((await programmer()).selection[0]).toBe(rig.f3);

  // The keyboard opens it too (Shift+F10 with the list focused).
  await row(page, '2').click();
  await page.keyboard.press('Shift+F10');
  await expect(menuOf(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menuOf(page)).toBeHidden();
});
