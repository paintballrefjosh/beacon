import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FAKE_DEV_DEVICES, FakeMidiDriver, RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { dockTab } from './dock.js';
import { pickMenuItem } from './menu.js';

/**
 * The workspace pages (SPEC §10.1): Patch, 2D, 3D, Consoles and Custom, each a dockview of its
 * own. Switching keeps the others mounted; the main panel of a page cannot be closed and starts
 * with about three quarters of the width; a customised page survives a reload; "Reset this page"
 * goes back to the default; the Cuelists panel of the 2D page has no dockview header of its own.
 * Screenshots of every page (dark and light, 1366x768 and 1920x1080) when E2E_SHOTS is set.
 *
 * Own server with the real engine on E2E_PORT + 12.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 12;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-pages-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new RealEngine(),
    surfaces: { midiDriver: new FakeMidiDriver(FAKE_DEV_DEVICES) },
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: { kind: 'pin', secret: '2468' },
  });
  await server.listen();
  await seedRig();
  stopServer = async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE });

/** A show with RGB pars on two universes, a Worship Set and a surface, so the pages have content. */
async function seedRig(): Promise<void> {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Pages Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Pages', venueId: venue.id })) as {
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
  for (const [universe, y] of [
    [1, 3],
    [2, 7],
  ] as const) {
    await admin.rawCommand('fixture.add', {
      profileId: profile.id,
      modeId: profile.modes[0]?.id,
      count: 6,
      name: `U${universe} Par {n}`,
      universe,
      startAddress: 1,
      position: { x: -5, y, z: 4 },
      spacing: { x: 2, y: 0, z: 0 },
    });
  }
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  for (const [number, name] of [
    ['1', 'Intro'],
    ['2', 'Song'],
  ] as const) {
    await admin.rawCommand('cue.create', { cuelistId: list.id, number, name, values: {} });
  }
  await admin.rawCommand('surface.create', {
    name: 'APC mini',
    kind: 'midi',
    enabled: true,
    templateId: 'akai-apc-mini-mk2',
    midi: { inputName: FAKE_DEV_DEVICES[0] ?? 'APC mini mk2 Control' },
  });
}

async function signIn(page: Page, name: string, pin: string, hash = ''): Promise<void> {
  await page.goto(`/${hash}`);
  await expect(page.getByRole('heading', { name: 'Beacon' })).toBeVisible();
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('page-nav')).toBeVisible();
}

const nav = (page: Page): Locator => page.getByRole('navigation', { name: 'Pages' });
const pageLink = (page: Page, name: string): Locator => nav(page).getByRole('link', { name });
const pageRoot = (page: Page, id: string): Locator => page.getByTestId(`page-${id}`);

async function goTo(page: Page, name: string, id: string): Promise<void> {
  await pageLink(page, name).click();
  await expect(pageLink(page, name)).toHaveAttribute('aria-current', 'page');
  await expect(pageRoot(page, id)).toBeVisible();
}

/** The width of the group that holds a panel, as a share of the page's dock area. */
async function widthShare(page: Page, id: string, panel: RegExp | string): Promise<number> {
  const root = pageRoot(page, id);
  const dock = await root.boundingBox();
  const group = await root
    .locator('.dv-groupview')
    .filter({ has: page.locator('.dv-tab').filter({ hasText: panel }) })
    .first()
    .boundingBox();
  if (!dock || !group) throw new Error(`cannot measure ${String(panel)} on ${id}`);
  return group.width / dock.width;
}

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['dark', 'light']) {
    await page.evaluate((value) => {
      document.documentElement.dataset['theme'] = value;
    }, theme);
    await page.screenshot({ path: `${SHOTS}/pages-${name}-${theme}.png` });
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
}

// First in the file: the pages are still as built in, before the other tests customise them.
test('screenshots of every page', async ({ page }) => {
  test.skip(!SHOTS, 'screenshots are taken when E2E_SHOTS is set');
  test.setTimeout(240_000);
  await signIn(page, 'Admin', '1234', '#/2d');
  for (const [width, height] of [
    [1366, 768],
    [1920, 1080],
  ] as const) {
    await page.setViewportSize({ width, height });
    for (const [name, id] of [
      ['Patch', 'patch'],
      ['2D', '2d'],
      ['3D', '3d'],
      ['Consoles', 'consoles'],
      ['Custom', 'custom'],
    ] as const) {
      await goTo(page, name, id);
      await page.waitForTimeout(800);
      await shots(page, `${id}-${width}x${height}`);
    }
  }
});

test('page switcher: five pages, the URL hash follows, shortcuts and a bookmark open a page', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234');
  // An Admin with nothing saved starts on the 2D page, and the URL says so.
  await expect(pageLink(page, '2D')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/#\/2d$/);
  await expect(nav(page).getByRole('link')).toHaveText(['Patch', '2D', '3D', 'Consoles', 'Custom']);

  await goTo(page, 'Patch', 'patch');
  await expect(page).toHaveURL(/#\/patch$/);
  await expect(pageRoot(page, 'patch').getByRole('tab', { name: 'Patch' })).toBeVisible();
  // The 2D page stays mounted but hidden.
  await expect(pageRoot(page, '2d')).toBeHidden();
  await expect(pageRoot(page, '2d')).toHaveCount(1);

  await page.keyboard.press('Control+Alt+4');
  await expect(pageLink(page, 'Consoles')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(/#\/consoles$/);
  await page.keyboard.press('Control+Alt+5');
  await expect(pageLink(page, 'Custom')).toHaveAttribute('aria-current', 'page');
  await page.keyboard.press('Control+Alt+3');
  await expect(pageLink(page, '3D')).toHaveAttribute('aria-current', 'page');

  // The browser's back button steps back through the pages.
  await page.goBack();
  await expect(pageLink(page, 'Custom')).toHaveAttribute('aria-current', 'page');

  // A bookmark (or a new window) opens the page the hash names.
  await page.goto('/#/consoles');
  await expect(pageLink(page, 'Consoles')).toHaveAttribute('aria-current', 'page');
  await expect(pageRoot(page, 'consoles')).toBeVisible();
});

test('every page starts with its main panel at about three quarters of the width', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 860 });
  await signIn(page, 'Admin', '1234');
  await goTo(page, '2D', '2d');
  await expect(dockTab(page, '2D Plan')).toBeVisible();
  const plan = await widthShare(page, '2d', '2D Plan');
  expect(plan).toBeGreaterThan(0.7);
  expect(plan).toBeLessThan(0.8);
  // The Cuelists panel sits above the plan, in the same column.
  const cuelists = pageRoot(page, '2d').getByRole('tablist', { name: 'Cuelists' });
  const planBox = await pageRoot(page, '2d')
    .locator('.dv-tab')
    .filter({ hasText: '2D Plan' })
    .boundingBox();
  const listsBox = await cuelists.boundingBox();
  expect(listsBox && planBox && listsBox.y < planBox.y).toBe(true);

  await goTo(page, '3D', '3d');
  const viz = await widthShare(page, '3d', '3D Visualizer');
  expect(viz).toBeGreaterThan(0.7);
  expect(viz).toBeLessThan(0.8);

  await goTo(page, 'Consoles', 'consoles');
  const surfaces = await widthShare(page, 'consoles', 'Control surfaces');
  expect(surfaces).toBeGreaterThan(0.7);
  expect(surfaces).toBeLessThan(0.8);
  await expect(page.getByTestId('surface-APC mini')).toBeVisible();

  await goTo(page, 'Patch', 'patch');
  const patch = await widthShare(page, 'patch', /^Patch$/);
  expect(patch).toBeGreaterThan(0.65);
  expect(patch).toBeLessThan(0.8);
  await expect(
    pageRoot(page, 'patch').locator('.dv-tab').filter({ hasText: 'Fixture Library' }),
  ).toBeVisible();
});

test('the main panel of a page cannot be closed; other panels can', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '#/2d');
  const root = pageRoot(page, '2d');
  const planTab = root.locator('.dv-tab').filter({ hasText: '2D Plan' });
  await expect(planTab).toBeVisible();
  await expect(planTab.getByRole('button', { name: 'Close panel' })).toHaveCount(0);

  // Another panel has a close button, and closes.
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Clock/ }).click();
  const clockTab = root.locator('.dv-tab').filter({ hasText: 'Clock' });
  await expect(clockTab).toBeVisible();
  await clockTab.getByRole('button', { name: 'Close panel' }).click();
  await expect(clockTab).toHaveCount(0);

  // Add panel on 2D for the main panel itself just focuses it.
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /2D Plan/ }).click();
  await expect(root.locator('.dv-tab').filter({ hasText: '2D Plan' })).toHaveCount(1);
});

test('the Cuelists panel on the 2D page has no dockview header of its own', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '#/2d');
  const root = pageRoot(page, '2d');
  const lists = root.getByRole('tablist', { name: 'Cuelists' });
  await expect(lists.getByRole('tab', { name: 'Live' })).toBeVisible();
  await expect(lists.getByRole('tab', { name: /Worship Set/ })).toBeVisible();
  // No dockview tab for it...
  await expect(root.locator('.dv-tab').filter({ hasText: 'Cuelists' })).toBeHidden();
  const group = root
    .locator('.dv-groupview')
    .filter({ has: page.getByRole('tablist', { name: 'Cuelists' }) });
  await expect(group.locator('.dv-tabs-and-actions-container')).toBeHidden();
  // ... and the panel's own tabs are the top of the area: they start at the group's top edge.
  const groupBox = await group.boundingBox();
  const listsBox = await lists.boundingBox();
  expect(groupBox && listsBox && listsBox.y - groupBox.y < 12).toBe(true);

  // On a laptop screen the default cuelist area still shows cue rows, not only its toolbar.
  await page.setViewportSize({ width: 1366, height: 768 });
  const firstCue = group.locator('[role="row"][data-id]').first();
  await expect(firstCue).toBeVisible();
  const cueBox = await firstCue.boundingBox();
  const areaBox = await group.boundingBox();
  expect(
    cueBox && areaBox && cueBox.y + cueBox.height <= areaBox.y + areaBox.height,
    'the first cue row is inside the cuelist area at 1366x768',
  ).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });

  // The header comes back when another panel joins the group, so its tabs can be switched, and
  // goes again when that panel leaves.
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Clock/ }).click();
  const clockTab = root.locator('.dv-tab').filter({ hasText: 'Clock' });
  await expect(clockTab).toBeVisible();
  const planGroup = root
    .locator('.dv-groupview')
    .filter({ has: page.locator('.dv-tab').filter({ hasText: '2D Plan' }) });
  // Wherever the Clock opened, drop it onto the 2D Plan group: the Cuelists group is alone again.
  await dragTabTo(page, clockTab, planGroup);
  await expect(planGroup.locator('.dv-tab').filter({ hasText: 'Clock' })).toBeVisible();
  await expect(group.locator('.dv-tab')).toBeHidden();
  // Drop it onto the Cuelists group: both tabs are there (the panel's tab is named after the
  // selected cuelist).
  await dragTabTo(page, planGroup.locator('.dv-tab').filter({ hasText: 'Clock' }), group);
  const joined = root
    .locator('.dv-groupview')
    .filter({ has: page.locator('.dv-tab').filter({ hasText: 'Clock' }) });
  await expect(joined.locator('.dv-tab')).toHaveCount(2);
  await expect(joined.locator('.dv-tab').filter({ hasText: 'Worship Set' })).toBeVisible();
  // The Custom page keeps its dockview header on the Cuelists panel (it is not a 2D page).
  await goTo(page, 'Custom', 'custom');
  await expect(
    pageRoot(page, 'custom').locator('.dv-tab').filter({ hasText: 'Worship Set' }),
  ).toBeVisible();
});

/** Drag a tab to the middle of a group (a drop on a group's body adds the panel as a tab). */
async function dragTabTo(page: Page, tab: Locator, group: Locator): Promise<void> {
  const from = await tab.boundingBox();
  const to = await group.boundingBox();
  if (!from || !to) throw new Error('cannot drag the tab');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 14 });
  await page.mouse.up();
}

test('a customised page survives a reload, and "Reset this page" brings the default back', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234', '#/3d');
  const root = pageRoot(page, '3d');
  // Make the header-less Cuelists group the active one: Add panel must still not cover it.
  await root.getByRole('tablist', { name: 'Cuelists' }).getByRole('tab', { name: 'Live' }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Clock/ }).click();
  await expect(root.locator('.dv-tab').filter({ hasText: 'Clock' })).toBeVisible();
  await expect(root.getByRole('tablist', { name: 'Cuelists' })).toBeVisible();
  // The other pages are not touched.
  await goTo(page, 'Patch', 'patch');
  await expect(pageRoot(page, 'patch').locator('.dv-tab').filter({ hasText: 'Clock' })).toHaveCount(
    0,
  );

  // The layout is saved after a pause; leaving the page flushes it.
  await page.waitForTimeout(3500);
  await page.reload();
  await expect(page.getByTestId('page-nav')).toBeVisible();
  await expect(pageLink(page, 'Patch')).toHaveAttribute('aria-current', 'page');
  await goTo(page, '3D', '3d');
  await expect(pageRoot(page, '3d').locator('.dv-tab').filter({ hasText: 'Clock' })).toBeVisible();

  // Reset this page: the Clock goes, the default layout is back.
  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('menuitem', { name: 'Reset this page to default' }).click();
  await expect(pageRoot(page, '3d').locator('.dv-tab').filter({ hasText: 'Clock' })).toHaveCount(0);
  await expect(page.getByText('This page is back to its default layout.')).toBeVisible();
  const viz = await widthShare(page, '3d', '3D Visualizer');
  expect(viz).toBeGreaterThan(0.7);
});

test('a layout that cannot be loaded at first is asked for again, and never overwritten', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234', '#/3d');
  const clock = pageRoot(page, '3d').locator('.dv-tab').filter({ hasText: 'Clock' });
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Clock/ }).click();
  await expect(clock).toHaveCount(1);
  await expect(page.getByTestId('layout-undo')).toBeEnabled();

  // The connection drops while the page reloads: it waits, says so, and shows the saved layout.
  const layouts = (url: URL) => url.pathname === '/api/v1/layouts';
  let lost = 0;
  await page.route(layouts, async (route) => {
    if (route.request().method() !== 'GET' || lost >= 4) return route.fallback();
    lost++;
    await route.abort('connectionreset');
  });
  await page.reload();
  await expect(page.getByText('Waiting for the Beacon server…')).toBeVisible();
  await expect(clock).toHaveCount(1, { timeout: 10_000 });
  expect(lost).toBe(4);
  await page.unroute(layouts);

  // The server keeps answering with an error: the default is shown, and changes are not saved.
  const writes: string[] = [];
  await page.route(layouts, async (route) => {
    if (route.request().method() !== 'GET') {
      writes.push(route.request().method());
      return route.fallback();
    }
    await route.fulfill({
      status: 500,
      json: { error: { code: 'INTERNAL', message: 'broken' } },
    });
  });
  await page.reload();
  await expect(page.getByText(/Your saved layout could not be loaded/)).toBeVisible();
  await expect(clock).toHaveCount(0);
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Output Monitor/ }).click();
  await page.waitForTimeout(3500); // longer than the wait before an autosave
  await page.unroute(layouts);
  await page.reload();
  await expect(clock).toHaveCount(1);
  expect(writes).toEqual([]);
});

test('a panel added while the page still settles is saved', async ({ page }) => {
  // A slow computer: the 300 ms in which a new layout settles last 5 seconds.
  await page.addInitScript(() => {
    const real = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, ms?: number, ...args: unknown[]) =>
      real(run, ms === 300 ? 5000 : ms, ...args)) as typeof window.setTimeout;
  });
  await signIn(page, 'Admin', '1234', '#/3d');
  const monitor = pageRoot(page, '3d').locator('.dv-tab').filter({ hasText: 'Output Monitor' });
  await expect(monitor).toHaveCount(0);
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Output Monitor/ }).click();
  await expect(monitor).toHaveCount(1);
  await page.reload();
  await expect(monitor).toHaveCount(1);
});

test('layout undo works per page', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '#/2d');
  const undo = page.getByTestId('layout-undo');
  await expect(undo).toBeDisabled();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Clock/ }).click();
  await expect(undo).toBeEnabled();

  // The Custom page has a history of its own: nothing to undo there yet.
  await goTo(page, 'Custom', 'custom');
  await expect(undo).toBeDisabled();
  await goTo(page, '2D', '2d');
  await expect(undo).toBeEnabled();
  await undo.click();
  await expect(pageRoot(page, '2d').locator('.dv-tab').filter({ hasText: 'Clock' })).toHaveCount(0);
});

test('Control Surfaces in the Setup menu goes to the Consoles page, and not to Settings', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234', '#/custom');
  await pickMenuItem(page, 'Setup', 'Control surfaces');
  await expect(pageLink(page, 'Consoles')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toHaveCount(0);
  await expect(page.getByTestId('surface-APC mini')).toBeVisible();
});

test('an Operator sees no Consoles page, and no Control Surfaces in the Setup menu', async ({
  page,
}) => {
  await signIn(page, 'Sarah', '2468');
  await expect(nav(page).getByRole('link')).toHaveText(['Patch', '2D', '3D', 'Custom']);
  // Operators start on Custom (their Service panel).
  await expect(pageLink(page, 'Custom')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('menubar').getByRole('menuitem', { name: 'Setup' })).toHaveCount(0);
  // A bookmark to a page they cannot see lands on their own start page.
  await page.goto('/#/consoles');
  await expect(pageLink(page, 'Custom')).toHaveAttribute('aria-current', 'page');
});
