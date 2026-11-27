import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * Release 0.0.3 feedback:
 *  1. dragging a fixture type over the Patch grid outlines every address it takes (in the mode
 *     the drop would use), and says whether it fits or why not;
 *  2. Add Fixtures shows the names the new fixtures will get in their first pending cells;
 *  3. Fixture Controls warns when Live holds values on the selected fixtures while a cue is
 *     being edited, with a Release from Live button, and the 2D plan marks those fixtures;
 *  4. the page buttons sit centered between the Help menu and Show Lock, with nothing
 *     overlapping at 1024, 1366 and 1920 px.
 * Screenshots (dark and light, `ux3-` prefix) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 12.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 12;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-ux3-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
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

test.use({ baseURL: BASE, viewport: { width: 1366, height: 768 } });
test.describe.configure({ mode: 'serial' });

/** The same screenshot in the dark and the light theme (switched on the page itself). */
async function shots(page: Page, name: string, target?: Locator): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    const path = `${SHOTS}/ux3-${name}-${value}.png`;
    if (target) await target.screenshot({ path });
    else await page.screenshot({ path });
  }
  await theme('dark');
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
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

const idList = z.array(z.object({ id: z.string() }));
const programmerSchema = z.object({
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});

/** The rig the tests share: Mover 1 on 1.001-004, Mover 2 on 1.011-014, a 4 and a 6 channel mode. */
async function seedRig(): Promise<BeaconClient> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'UX Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const mode = (name: string, attributes: string[]) => ({
    id: crypto.randomUUID(),
    name,
    footprint: attributes.length,
    channels: attributes.map((attribute, offset) => ({ offset, attribute })),
  });
  const par = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'LED Par',
    shortName: 'LED Par',
    source: 'user',
    modes: [
      mode('Standard', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']),
      mode('Extended', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B', 'Strobe', 'Macro']),
    ],
  };
  await client.rawCommand('profile.add', par);
  for (const [name, startAddress, x] of [
    ['Mover 1', 1, -2],
    ['Mover 2', 11, 2],
  ] as const) {
    await client.rawCommand('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 1,
      name,
      universe: 1,
      startAddress,
      position: { x, y: 4, z: 4 },
    });
  }
  // A cuelist with two cues, for the Live warning.
  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const list = (await client.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const full = Object.fromEntries(
    fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 1 } }]),
  );
  for (const [number, name] of [
    ['1', 'Intro'],
    ['3', 'Bridge'],
  ] as const) {
    await client.rawCommand('cue.create', { cuelistId: list.id, number, name, values: full });
  }
  return client;
}

let admin: BeaconClient;

/** A cell of the Patch grid by address. */
const cell = (grid: Locator, address: number): Locator =>
  grid.locator(`[data-address="${address}"]`);

async function centerOf(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('not on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

test('dragging a fixture type over the Patch grid outlines its whole footprint and says if it fits', async ({
  page,
}) => {
  admin = await seedRig();
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^Fixture Library/);
  await split(page, 'Fixture Library', 'Patch', 'right');

  const grid = page.getByTestId('patch-grid');
  await expect(grid.getByRole('button', { name: /^1 Mover 1/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /^2 Mover 2/ })).toBeVisible();

  // This venue's LED Par, in its 6 channel Extended mode.
  await page.getByRole('tab', { name: 'This venue' }).click();
  const item = page.getByRole('button', { name: /^LED Par/ });
  await item.click();
  await page
    .getByRole('combobox', { name: 'Channel configuration' })
    .selectOption({ label: 'Extended · 6 ch' });

  const status = page.getByTestId('patch-drop-status');
  const ghost = grid.locator('[data-address][data-ghost]');

  /** Pick the library item up and nudge it, so the browser starts the drag. */
  const pickUp = async () => {
    const start = await centerOf(item);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x - 8, start.y - 8, { steps: 3 });
    return start;
  };
  const flyTo = async (address: number) => {
    const at = await centerOf(cell(grid, address));
    await page.mouse.move(at.x, at.y, { steps: 10 });
  };

  // First drag, with the end of the universe scrolled into view: it runs past 512.
  await cell(grid, 512).scrollIntoViewIfNeeded();
  const start = await pickUp();
  await flyTo(510);
  await expect(ghost).toHaveCount(3);
  await expect(cell(grid, 512)).toHaveAttribute('data-fit', 'bad');
  await expect(status).toHaveAttribute('data-fit', 'bad');
  await expect(status).toContainText('Acme LED Par, Extended mode');
  await expect(status).toContainText('needs 6 channels, only 3 left');
  // Let go outside the grid: nothing happens.
  await page.mouse.move(start.x, start.y, { steps: 10 });
  await page.mouse.up();
  await expect(ghost).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await expect(grid.locator('[data-fixture]')).toHaveCount(8);

  // Second drag at the start of the universe.
  await cell(grid, 5).scrollIntoViewIfNeeded();
  await pickUp();

  // 1.005-1.010 is the gap between Mover 1 and Mover 2: exactly 6 channels. It fits.
  await flyTo(5);
  await expect(ghost).toHaveCount(6);
  for (const address of [5, 6, 7, 8, 9, 10]) {
    await expect(cell(grid, address)).toHaveAttribute('data-ghost', 'true');
    await expect(cell(grid, address)).toHaveAttribute('data-fit', 'ok');
  }
  await expect(cell(grid, 11)).not.toHaveAttribute('data-ghost', 'true');
  await expect(status).toHaveAttribute('data-fit', 'ok');
  await expect(status).toContainText('Acme LED Par, Extended mode');
  await expect(status).toContainText('1.005–1.010 (6 channels). Fits here.');
  await shots(page, 'drag-fits');

  // One address to the right it runs into Mover 2: the whole footprint is red, with the reason.
  await flyTo(6);
  await expect(ghost).toHaveCount(6);
  await expect(cell(grid, 11)).toHaveAttribute('data-fit', 'bad');
  await expect(status).toHaveAttribute('data-fit', 'bad');
  await expect(status).toContainText('overlaps Mover 2');
  await shots(page, 'drag-overlaps');

  // Back to the gap and drop: it is patched there, in the Extended mode.
  await flyTo(5);
  await expect(status).toHaveAttribute('data-fit', 'ok');
  await page.mouse.up();
  const placed = cell(grid, 5);
  await expect(placed).toHaveAttribute('data-fixture', /.+/);
  await expect(placed).toHaveAttribute('title', /Extended/);
  await expect(placed).toHaveAttribute('title', /1\.005–1\.010 \(6 channels\)/);
  await expect(status).toHaveCount(0);
});

test('re-addressing a patched fixture by dragging shows the same outline and verdict', async ({
  page,
}) => {
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  const grid = page.getByTestId('patch-grid');
  await expect(grid).toBeVisible();
  const status = page.getByTestId('patch-drop-status');
  // Mover 2 (1.011-014) grabbed on its first address, dragged over the new LED Par at 1.005-010.
  const from = await centerOf(cell(grid, 11));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  const over = await centerOf(cell(grid, 8));
  await page.mouse.move(over.x, over.y, { steps: 12 });
  await expect(grid.locator('[data-address][data-ghost]')).toHaveCount(4);
  await expect(status).toHaveAttribute('data-fit', 'bad');
  await expect(status).toContainText('overlaps LED Par');
  // A free place: it fits (it does not collide with itself).
  const free = await centerOf(cell(grid, 100));
  await page.mouse.move(free.x, free.y, { steps: 12 });
  await expect(status).toHaveAttribute('data-fit', 'ok');
  await expect(status).toContainText('2 Mover 2');
  await page.mouse.up();
  await expect(cell(grid, 100)).toHaveAttribute('data-fixture', /.+/);
  await expect(cell(grid, 11)).not.toHaveAttribute('data-fixture', /.+/);
});

test('Add Fixtures shows the names the new fixtures will get in the pending cells', async ({
  page,
}) => {
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^Add Fixtures/);
  await split(page, 'Add Fixtures', 'Patch', 'right');
  const grid = page.getByTestId('patch-grid');
  const form = page.getByTestId('patch-add-form');
  await expect(grid).toBeVisible();

  await form.getByRole('option', { name: /LED Par/ }).click();
  await form.getByLabel('How many').fill('3');
  await form.getByLabel('Start address').fill('21');
  const pending = grid.locator('[data-pending-label]');
  // The form follows the next free fixture number (Mover 1, Mover 2 and the LED Par are 1-3).
  await expect(pending).toHaveCount(3);
  const first = await pending.nth(0).textContent();
  const number = Number(/(\d+)$/.exec(first ?? '')?.[1]);
  expect(number).toBeGreaterThan(3);
  await expect(pending.nth(0)).toHaveText(`LED Par ${number}`);
  await expect(pending.nth(1)).toHaveText(`LED Par ${number + 1}`);
  await expect(pending.nth(2)).toHaveText(`LED Par ${number + 2}`);
  // Each sits in the first cell of its own outlined run: 21, 25 and 29.
  await expect(cell(grid, 21).locator('[data-pending-label]')).toHaveText(`LED Par ${number}`);
  await expect(cell(grid, 25).locator('[data-pending-label]')).toHaveText(`LED Par ${number + 1}`);
  await expect(cell(grid, 29).locator('[data-pending-label]')).toHaveText(`LED Par ${number + 2}`);
  await expect(cell(grid, 21)).toHaveAttribute('data-preview', 'true');
  await shots(page, 'pending-names');

  // They follow the name pattern and the first number as it is typed.
  await form.getByLabel('Name').fill('Wash {n}');
  await form.getByLabel('First fixture number').fill('40');
  await expect(cell(grid, 21).locator('[data-pending-label]')).toHaveText('Wash 40');
  await expect(cell(grid, 29).locator('[data-pending-label]')).toHaveText('Wash 42');
  // Not patching now: nothing pending on the grid.
  await form.getByLabel('Patch them now').uncheck();
  await expect(pending).toHaveCount(0);
});

test('Add Fixtures refuses addresses that are taken or past 512, and says why', async ({
  page,
}) => {
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^Add Fixtures/);
  await split(page, 'Add Fixtures', 'Patch', 'right');
  const grid = page.getByTestId('patch-grid');
  const form = page.getByTestId('patch-add-form');
  await expect(grid).toBeVisible();
  await form.getByRole('option', { name: /LED Par/ }).click();
  const address = form.getByLabel('Start address');
  const add = form.getByRole('button', { name: 'Add to patch' });
  // By now Mover 1 is on 1-4, the dragged LED Par on 5-10 and Mover 2 on 100-103.
  await address.fill('21');
  await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  await expect(add).toBeEnabled();

  // At the start of the range: it runs into Mover 1.
  await address.fill('3');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(address).toHaveAccessibleDescription(/Addresses 1\.003–1\.006 overlap 1 Mover 1/);
  await expect(address).toHaveAttribute('title', /overlap 1 Mover 1/);
  await expect(add).toBeDisabled();
  // The grid shows the taken cells in the conflict style.
  await expect(cell(grid, 3)).toHaveAttribute('data-preview-bad', 'true');
  await expect(cell(grid, 4)).toHaveAttribute('data-preview-bad', 'true');
  await shots(page, 'add-overlap');

  // In the middle of a batch: three fixtures from 93 are 93-96, 97-100 and 101-104. The first
  // is free; the second and third hit Mover 2.
  await address.fill('93');
  await form.getByLabel('How many').fill('3');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(address).toHaveAccessibleDescription(/overlap 2 Mover 2 \(1\.100–1\.103\)/);
  await expect(add).toBeDisabled();
  await expect(cell(grid, 100)).toHaveAttribute('data-preview-bad', 'true');
  await expect(cell(grid, 94)).toHaveAttribute('data-preview', 'true');
  await expect(cell(grid, 94)).not.toHaveAttribute('data-preview-bad', 'true');

  // Past the end of the universe: how many channels it needs and how many are left.
  await address.fill('505');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(address).toHaveAccessibleDescription(
    'Needs 12 channels from 505; only 8 left in universe 1.',
  );
  await expect(add).toBeDisabled();

  // "Use the next free address" is the explicit way out, and shows what it picked.
  await form.getByRole('button', { name: 'Use next free' }).click();
  await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  await expect(add).toBeEnabled();
  const chosen = Number(await address.inputValue());
  expect(chosen).toBeGreaterThanOrEqual(11);
  expect(chosen).not.toBe(505);
});

test('Fixture Controls warns while Live holds the selected fixtures, and releases them', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Fixture Controls/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  // A cuelist tab edits its first cue, so start on the Live tab.
  await cuelistTab(page, 'Live').click();

  // The two placed fixtures (the LED Par dropped from the Library has no place on the plan yet).
  const fixtures = (await admin.request('GET', '/fixtures', { schema: idList })).slice(0, 2);
  const plan = page.getByLabel('2D plan of the stage');
  const readout = (id: string) => page.locator(`li[data-fixture-id="${id}"]`);
  const card = page.getByTestId('live-holds-card');
  const row = (n: string) => page.locator(`[role="row"][data-number="${n}"]`);
  const live = async () =>
    (await admin.request('GET', '/programmer', { schema: programmerSchema })).values;

  // Live: select the first fixture on the plan and set its intensity (the Live buffer holds it).
  await plan.click({ position: { x: 5, y: 5 } });
  await plan.press('Control+a');
  await expect(page.getByText('2 selected').first()).toBeVisible();
  await page
    .getByRole('region', { name: 'Intensity' })
    .getByRole('button', { name: 'Intensity 50 percent' })
    .click();
  await expect.poll(async () => Object.keys(await live()).length).toBe(2);
  // Editing Live itself: no warning, but the plan already marks what Live holds.
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('plan-live-held')).toContainText('Live is holding 2 fixtures');
  for (const f of fixtures) await expect(readout(f.id)).toHaveAttribute('data-live-held', 'true');
  await expect(page.getByTestId('edits-to')).toHaveText('→ Live');

  // Select cue 3: the plan previews it, Fixture Controls warns, the marks stay.
  await cuelistTab(page, 'Worship Set').click();
  await row('3').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 3');
  await expect(card).toBeVisible();
  await expect(card).toContainText(
    "Live is holding all 2 selected fixtures (intensity). Changes to Cue 3 won't show on these until Live lets go.",
  );
  await expect(page.getByTestId('plan-live-held')).toBeVisible();
  for (const f of fixtures) await expect(readout(f.id)).toHaveAttribute('data-live-held', 'true');
  // It is the first thing in the panel.
  const panelBox = await page.getByTestId('edits-to').evaluate((el) => {
    const root = el.closest<HTMLElement>('[class*="root"]');
    return root?.firstElementChild?.getAttribute('data-testid') ?? '';
  });
  expect(panelBox).toBe('live-holds-card');
  // It pulses for a few seconds, then holds still.
  expect(await card.evaluate((el) => el.getAnimations().length)).toBeGreaterThan(0);
  await shots(page, 'live-card');
  await expect
    .poll(() => card.evaluate((el) => el.getAnimations().length), { timeout: 8000 })
    .toBe(0);

  // Release from Live: just these fixtures; the card and the marks go.
  await card.getByRole('button', { name: 'Release from Live' }).click();
  await expect(card).toHaveCount(0);
  await expect.poll(async () => Object.keys(await live()).length).toBe(0);
  await expect(page.getByTestId('plan-live-held')).toHaveCount(0);
  for (const f of fixtures)
    await expect(readout(f.id)).not.toHaveAttribute('data-live-held', 'true');
});

test('the warning card does not animate when the person prefers reduced motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signIn(page);
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Fixture Controls/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  // Hold the fixtures in Live first, then go to the cuelist.
  await cuelistTab(page, 'Live').click();
  const plan = page.getByLabel('2D plan of the stage');
  await plan.click({ position: { x: 5, y: 5 } });
  await plan.press('Control+a');
  await page
    .getByRole('region', { name: 'Intensity' })
    .getByRole('button', { name: 'Intensity 25 percent' })
    .click();
  await cuelistTab(page, 'Worship Set').click();
  await page.locator('[role="row"][data-number="3"]').getByRole('gridcell').first().click();
  const card = page.getByTestId('live-holds-card');
  await expect(card).toBeVisible();
  expect(await card.evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  expect(await card.evaluate((el) => el.getAnimations().length)).toBe(0);
  // Clean up for the next test.
  await card.getByRole('button', { name: 'Release from Live' }).click();
  await expect(card).toHaveCount(0);
});

for (const width of [1024, 1366, 1920]) {
  test(`top bar at ${width}px: pages centered between Help and Show Lock, nothing overlaps`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 768 });
    await signIn(page);
    await page.getByTestId('page-nav').waitFor();
    const bar = page.getByTestId('top-bar');
    const nav = page.getByTestId('page-nav');
    const help = page.getByRole('menubar').getByRole('menuitem', { name: 'Help', exact: true });
    const lock = page.getByRole('button', { name: 'Show unlocked' });
    await expect(lock).toBeVisible();

    const boxes = async () => {
      const [barBox, navBox, helpBox, lockBox] = await Promise.all([
        bar.boundingBox(),
        nav.boundingBox(),
        help.boundingBox(),
        lock.boundingBox(),
      ]);
      if (!barBox || !navBox || !helpBox || !lockBox) throw new Error('top bar not laid out');
      return { barBox, navBox, helpBox, lockBox };
    };
    const { navBox, helpBox, lockBox } = await boxes();
    // Centered in the space between the end of Help and the start of Show Lock (not the window).
    const gapCenter = (helpBox.x + helpBox.width + lockBox.x) / 2;
    expect(Math.abs(navBox.x + navBox.width / 2 - gapCenter)).toBeLessThanOrEqual(4);
    expect(navBox.x).toBeGreaterThanOrEqual(helpBox.x + helpBox.width);
    expect(navBox.x + navBox.width).toBeLessThanOrEqual(lockBox.x);

    // The bar does not scroll sideways, and no two of its parts overlap.
    const overflow = await bar.evaluate((el) => ({
      scroll: el.scrollWidth,
      client: el.clientWidth,
    }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.client);
    const parts = await bar.evaluate((el) => {
      const rects: { name: string; left: number; right: number }[] = [];
      const visit = (node: Element, name: string) => {
        const r = node.getBoundingClientRect();
        if (r.width > 0) rects.push({ name, left: r.left, right: r.right });
      };
      for (const child of Array.from(el.children)) {
        if (child.children.length > 0 && child.tagName === 'DIV') {
          for (const grand of Array.from(child.children)) {
            visit(grand, grand.getAttribute('data-testid') ?? grand.className);
          }
        } else visit(child, child.getAttribute('data-testid') ?? child.className);
      }
      return rects.sort((a, b) => a.left - b.left);
    });
    for (let i = 1; i < parts.length; i++) {
      const before = parts[i - 1];
      const part = parts[i];
      if (before && part) {
        expect(part.left, `${part.name} overlaps ${before.name}`).toBeGreaterThanOrEqual(
          before.right - 0.5,
        );
      }
    }
    // Every page is still a link with a name (icon-only pages keep it).
    for (const name of ['Patch', '2D', '3D', 'Consoles', 'Custom']) {
      await expect(nav.getByRole('link', { name, exact: true })).toBeVisible();
    }
    await shots(page, `topbar-${width}`, bar);
    if (width === 1366) await shots(page, 'topbar-1366-page');
  });
}

test('the Show Lock button says Show unlocked, then Show locked', async ({ page }) => {
  await signIn(page);
  const unlocked = page.getByRole('button', { name: 'Show unlocked' });
  await expect(unlocked).toHaveText('Show unlocked');
  await unlocked.click();
  const locked = page.getByRole('button', { name: 'Show locked' });
  await expect(locked).toHaveText('Show locked');
  await expect(locked).toHaveAttribute('aria-pressed', 'true');
  await locked.click();
  await expect(page.getByRole('button', { name: 'Show unlocked' })).toBeVisible();
});
