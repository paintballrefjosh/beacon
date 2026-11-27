import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { dockTab } from './dock.js';

/**
 * The panels of the Patch page working together: add fixtures with the Add Fixtures panel (the
 * grid outlines where they will land), see them on the right universe tab of the Patch grid,
 * select one (Fixture Details follows), re-address it by dragging, delete it from the Fixture Details
 * footer, and undo. Then the Library's "Use in patch". Screenshots (dark and light, 1366x768) when
 * E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 12.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 12;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-patchpage-'));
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
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: { kind: 'pin', secret: '2468' },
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
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  await theme('dark');
  await page.screenshot({ path: `${SHOTS}/patchpage-${name}-dark.png` });
  await theme('light');
  await page.screenshot({ path: `${SHOTS}/patchpage-${name}-light.png` });
  await theme('dark');
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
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

/** The Patch page's panels side by side: Patch on the left, Add Fixtures and Details on the right. */
async function openPatchPage(page: Page): Promise<void> {
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^Add Fixtures/);
  await addPanel(page, /^Fixture Details/);
  await split(page, 'Add Fixtures', 'Patch', 'right');
  await split(page, 'Fixture Details', 'Add Fixtures', 'bottom');
  await expect(dockTab(page, 'Patch').first()).toBeVisible();
}

async function seedRig(): Promise<void> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Patch Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const uid = () => crypto.randomUUID();
  const mode = (name: string, attributes: string[]) => ({
    id: uid(),
    name,
    footprint: attributes.length,
    channels: attributes.map((attribute, offset) => ({ offset, attribute })),
  });
  const par = {
    id: uid(),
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
  // One fixture already on 1.001 (number 1).
  await client.rawCommand('fixture.add', {
    profileId: par.id,
    modeId: par.modes[0]?.id,
    count: 1,
    name: 'Existing {n}',
    universe: 1,
    startAddress: 1,
  });
}

/** A cell of the grid by address. */
const cell = (grid: Locator, address: number): Locator =>
  grid.locator(`[data-address="${address}"]`);

test('add fixtures with the panel, then select, re-address, delete and undo on the grid', async ({
  page,
}) => {
  await seedRig();
  await signIn(page, 'Admin', '1234');
  await openPatchPage(page);

  const grid = page.getByTestId('patch-grid');
  const form = page.getByTestId('patch-add-form');
  await expect(grid).toBeVisible();
  await expect(form).toBeVisible();
  await expect(grid.getByRole('tab')).toHaveCount(1);
  await expect(grid.getByRole('button', { name: /^1 Existing 1/ })).toBeVisible();
  await expect(page.getByTestId('fixture-details-empty')).toBeVisible();
  await shots(page, '1-start');

  // Add Fixtures: pick the type, 3 fixtures on universe 2. The grid outlines where they land.
  await form.getByRole('option', { name: /LED Par/ }).click();
  await form.getByLabel('How many').fill('3');
  await form.getByLabel('Universe', { exact: true }).fill('2');
  await expect(form.getByLabel('Start address')).toHaveValue('1');
  const preview = form.getByRole('region', { name: 'Preview' });
  await expect(preview.getByRole('row')).toHaveCount(4);
  await expect(preview.getByRole('row').nth(1)).toContainText('2.001–004');
  await expect(preview.getByRole('row').nth(3)).toContainText('2.009–012');
  // A tab for universe 2 appears at once, so the preview can be seen there.
  await grid.getByRole('tab', { name: /Universe 2/ }).click();
  await expect(grid.locator('[data-address][data-preview]')).toHaveCount(12);
  await expect(cell(grid, 1)).toHaveAttribute('data-preview', 'true');
  await expect(cell(grid, 12)).toHaveAttribute('data-preview', 'true');
  await expect(cell(grid, 13)).not.toHaveAttribute('data-preview', 'true');
  await shots(page, '2-add-preview');

  // A click on a free address prefills the form.
  await cell(grid, 101).click();
  await expect(form.getByLabel('Start address')).toHaveValue('101');
  await expect(grid.locator('[data-address][data-preview]')).toHaveCount(12);
  await expect(cell(grid, 101)).toHaveAttribute('data-preview', 'true');
  await form.getByLabel('Start address').fill('1');
  await expect(cell(grid, 1)).toHaveAttribute('data-preview', 'true');

  await form.getByRole('button', { name: 'Add to patch' }).click();

  // They are on universe 2, numbers 2-4, with the fixture count on the tab.
  const tab2 = grid.getByRole('tab', { name: /Universe 2/ });
  await expect(tab2).toHaveAttribute('aria-selected', 'true');
  await expect(tab2.getByLabel('3 fixtures')).toBeVisible();
  await expect(grid.getByRole('tab', { name: /Universe 1/ }).getByLabel('1 fixture')).toBeVisible();
  await expect(grid.getByRole('button', { name: /^2 LED Par 2/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /^3 LED Par 3/ })).toBeVisible();
  await expect(grid.getByRole('button', { name: /^4 LED Par 4/ })).toBeVisible();
  // The form is ready for the next batch: its preview moves on to the next free addresses.
  await expect(form.getByLabel('Start address')).toHaveValue('13');
  await expect(cell(grid, 1)).not.toHaveAttribute('data-preview', 'true');
  await expect(cell(grid, 13)).toHaveAttribute('data-preview', 'true');
  // Adding selects the new fixtures, and Fixture Details summarises them.
  await expect(page.getByTestId('fixture-details-multi')).toContainText('3 fixtures selected');
  await shots(page, '3-added');

  // Select one: Fixture Details shows it (profile, mode, range, channels).
  await cell(grid, 6).click();
  const details = page.getByTestId('fixture-details');
  await expect(details.getByRole('heading', { level: 2 })).toContainText('3 LED Par 3');
  await expect(page.getByTestId('fixture-profile')).toHaveText('Acme LED Par');
  await expect(page.getByTestId('fixture-range')).toHaveText('2.005–2.008');
  await expect(page.getByTestId('fixture-channels').getByRole('row')).toHaveCount(5);
  await expect(page.getByTestId('fixture-channels')).toContainText('2.005');
  await expect(page.getByTestId('fixture-channels')).toContainText('ColorAdd_B');
  await shots(page, '4-selected');

  // Re-address it by dragging it from address 5 to address 101.
  const from = (await cell(grid, 5).boundingBox())!;
  const to = (await cell(grid, 101).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 15 });
  await expect(cell(grid, 101)).toHaveAttribute('data-ghost', 'true');
  await page.mouse.up();
  await expect(grid.getByRole('button', { name: /^3 LED Par 3/ })).toHaveAttribute(
    'title',
    /2\.101–2\.104/,
  );
  await expect(page.getByTestId('fixture-range')).toHaveText('2.101–2.104');
  await expect(cell(grid, 5)).not.toHaveAttribute('data-fixture', /.+/);

  // There is no selection bar; Delete is in the Fixture Details footer, after a confirmation.
  await expect(page.getByTestId('patch-selection-bar')).toHaveCount(0);
  await expect(page.getByRole('toolbar', { name: 'Patch tools' })).toContainText('1 selected');
  await shots(page, '5-moved');
  await page.getByTestId('fixture-details-footer').getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm).toContainText('3 LED Par 3');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect(grid.getByRole('button', { name: /^3 LED Par 3/ })).toHaveCount(0);
  await expect(tab2.getByLabel('2 fixtures')).toBeVisible();
  await expect(page.getByTestId('fixture-details-empty')).toBeVisible();

  // Undo brings it back (at the address it had been moved to).
  await page
    .getByRole('toolbar', { name: 'Patch tools' })
    .getByRole('button', { name: 'Undo', exact: true })
    .click();
  await expect(grid.getByRole('button', { name: /^3 LED Par 3/ })).toBeVisible();
  await expect(tab2.getByLabel('3 fixtures')).toBeVisible();
  await shots(page, '6-undone');
});

test('keyboard on the grid and inline edits in Fixture Details', async ({ page }) => {
  await signIn(page, 'Admin', '1234');
  await openPatchPage(page);
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('tab', { name: /Universe 2/ }).click();

  // Arrow keys move between fixtures (and select), Enter edits, Escape clears.
  const first = grid.getByRole('button', { name: /^2 LED Par 2/ });
  await first.focus();
  await page.keyboard.press('ArrowRight');
  // Test 1 left Par 3 on 2.101, so the next fixture by address is Par 4.
  await expect(grid.getByRole('button', { name: /^4 LED Par 4/ })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: /Edit fixture/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Rename in Fixture Details; the grid label follows.
  await grid.getByRole('button', { name: /^2 LED Par 2/ }).click();
  const name = page.getByTestId('fixture-details').getByLabel('Name');
  await name.fill('Stage Left');
  await name.press('Enter');
  await expect(grid.getByRole('button', { name: /^2 Stage Left/ })).toBeVisible();

  // Delete key asks first, and Cancel keeps the fixture.
  await grid.getByRole('button', { name: /^2 Stage Left/ }).focus();
  await page.keyboard.press('Delete');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(grid.getByRole('button', { name: /^2 Stage Left/ })).toBeVisible();

  // The Grid / List toggle keeps the selection.
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  await expect(page.locator('[role="row"][data-number="2"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'Grid' }).click();
});

test('Library: Patch fixture loads the type and mode into the open Add Fixtures panel', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234');
  await openPatchPage(page);
  await addPanel(page, /^Fixture Library/);
  await page.getByRole('tab', { name: 'This venue' }).click();
  await page.getByRole('button', { name: /^LED Par/ }).click();
  await page.getByRole('combobox', { name: 'Channel configuration' }).selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Patch fixture' }).click();
  // The Add Fixtures panel is on screen with the type and the mode chosen in the Library.
  await dockTab(page, 'Add Fixtures').first().click();
  const form = page.getByTestId('patch-add-form');
  await expect(form).toContainText('Acme LED Par');
  await expect(form.getByLabel('Mode')).toHaveValue('1');
  await shots(page, '7-library');
});

test('an operator sees the grid and the details, with no way to edit', async ({ page }) => {
  await signIn(page, 'Sarah', '2468');
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^Add Fixtures/);
  await addPanel(page, /^Fixture Details/);
  await split(page, 'Fixture Details', 'Patch', 'right');
  await dockTab(page, 'Patch').first().click();
  const grid = page.getByTestId('patch-grid');
  await expect(grid).toBeVisible();
  await grid.getByRole('tab', { name: /Universe 2/ }).click();
  await grid.getByRole('button', { name: /^3 LED Par 3/ }).click();
  const details = page.getByTestId('fixture-details');
  await expect(details.getByLabel('Name')).toBeDisabled();
  await expect(page.getByTestId('fixture-details-edit')).toHaveCount(0);
  await expect(page.getByTestId('fixture-details-footer')).toHaveCount(0);
  await grid.getByRole('button', { name: /^3 LED Par 3/ }).dblclick();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await dockTab(page, 'Add Fixtures').first().click();
  await expect(page.getByText(/Only an administrator can add fixtures/)).toBeVisible();
  await expect(page.getByTestId('patch-add-form')).toHaveCount(0);
});
