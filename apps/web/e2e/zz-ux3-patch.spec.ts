import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { dockTab } from './dock.js';

/**
 * The Patch page, release 0.0.3 follow-ups:
 *  A. Adding fixtures is a popup, not a panel: the Library's Patch fixture button and a
 *     double-click on a free address open it prefilled; it does not cover the grid; the pending
 *     names and the red overlap field work while it is open.
 *  B. The Library: the details card follows the result list however few results there are (1, 5,
 *     50); the modes are a dropdown with the channel count; one Patch fixture button.
 *  C. Fixture Details: Delete at the bottom left (Revert and Save at the right), no Edit button, staged edits applied by Save as
 *     ONE undo step, inline validation, and Apply / Discard / Cancel when leaving with edits.
 * Screenshots (dark and light, `ux3-` prefix) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 13.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 13;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-ux3-patch-'));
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
  await page.goto('/#/patch');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('patch-grid')).toBeVisible();
}

const fixtureList = z.array(
  z.object({
    id: z.string(),
    number: z.number(),
    name: z.string(),
    modeId: z.string(),
    patch: z.object({ universe: z.number(), address: z.number() }).nullable(),
  }),
);
const history = z.object({
  undo: z.array(z.object({ command: z.string(), summary: z.string() })),
  redo: z.array(z.object({ command: z.string(), summary: z.string() })),
});

let admin: BeaconClient;
let parModes: string[] = [];

/** Mover 1 on 1.001-004, Mover 2 on 1.011-014, a 4 and a 6 channel mode; plenty of fixture types. */
async function seed(): Promise<BeaconClient> {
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
  const profile = (manufacturer: string, model: string, modes = 1) => ({
    id: crypto.randomUUID(),
    manufacturer,
    model,
    shortName: model.slice(0, 12),
    source: 'user',
    modes: [
      mode('Standard', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']),
      ...(modes > 1
        ? [
            mode('Extended', [
              'Dimmer',
              'ColorAdd_R',
              'ColorAdd_G',
              'ColorAdd_B',
              'Strobe',
              'Macro',
            ]),
          ]
        : []),
    ],
  });
  const par = profile('Acme', 'LED Par', 2);
  parModes = par.modes.map((m) => m.id);
  await client.rawCommand('profile.add', par);
  for (const [name, startAddress] of [
    ['Mover 1', 1],
    ['Mover 2', 11],
  ] as const) {
    await client.rawCommand('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 1,
      name,
      universe: 1,
      startAddress,
    });
  }
  await client.rawCommand('profile.add', profile('Solo Co', 'Solo Spot'));
  for (let i = 1; i <= 5; i++)
    await client.rawCommand('profile.add', profile('Five Co', `Five Par ${i}`));
  for (let i = 1; i <= 50; i++) {
    await client.rawCommand(
      'profile.add',
      profile('Gap Co', `Gap Mover ${String(i).padStart(2, '0')}`),
    );
  }
  return client;
}

const cell = (grid: Locator, address: number): Locator =>
  grid.locator(`[data-address="${address}"]`);

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error('not on screen');
  return b;
}

const fixtures = () => admin.request('GET', '/fixtures', { schema: fixtureList });
const fixtureNamed = async (name: string) => (await fixtures()).find((f) => f.name === name);

test('B: the details card follows the result list for 1, 5 and 50 results, modes are a dropdown, one Patch fixture button', async ({
  page,
}) => {
  admin = await seed();
  await signIn(page);
  // The Patch page no longer carries an Add Fixtures tab.
  await expect(dockTab(page, 'Library').first()).toBeVisible();
  await expect(dockTab(page, 'Add Fixtures')).toHaveCount(0);

  await page.getByRole('tab', { name: 'This venue' }).click();
  const search = page.getByLabel('Search', { exact: true });
  const card = page.getByRole('region', { name: 'Fixture details', exact: true });
  const pane = page.getByRole('region', { name: 'Fixture types', exact: true });

  const check = async (query: string, count: number) => {
    await search.fill(query);
    const rows = page
      .getByRole('list', { name: 'Fixture types in this venue' })
      .getByRole('listitem');
    await expect(rows).toHaveCount(count);
    await rows.first().getByRole('button').first().click();
    await expect(card.getByRole('heading', { level: 2 })).toBeVisible();
    const paneBox = await box(pane);
    const cardBox = await box(card);
    const listBox = await box(page.getByRole('list', { name: 'Fixture types in this venue' }));
    // The card sits right under the list: no empty band between them (one gap of spacing).
    if (cardBox.y > paneBox.y) {
      const gap = cardBox.y - (paneBox.y + Math.min(paneBox.height, listBox.height));
      expect(gap, `${count} result(s): gap between list and card`).toBeLessThan(32);
      expect(gap).toBeGreaterThanOrEqual(0);
    }
    // And the list keeps to its own pane: it scrolls instead of pushing the card out.
    expect(paneBox.height).toBeLessThanOrEqual(270);
    await shots(page, `library-${count}-results`);
  };
  await check('solo', 1);
  await check('five par', 5);
  await check('gap mover', 50);

  // The details card: no buttons above, modes in a dropdown with the channel count and the
  // channels under it, and one primary Patch fixture button at the lower right.
  await search.fill('led par');
  await page
    .getByRole('list', { name: 'Fixture types in this venue' })
    .getByRole('button')
    .first()
    .click();
  const modes = card.getByRole('combobox', { name: 'Channel configuration' });
  await expect(modes).toBeVisible();
  await expect(card.getByTestId('mode-channel-count')).toHaveText(/Uses 4 channels/);
  await modes.selectOption({ index: 1 });
  await expect(card.getByTestId('mode-channel-count')).toHaveText(/Uses 6 channels/);
  await expect(card.getByRole('row')).toHaveCount(7); // header + 6 channels
  await expect(card.getByRole('button', { name: 'Use in patch' })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Add fixtures…' })).toHaveCount(0);
  const patchButton = card.getByRole('button', { name: 'Patch fixture' });
  await expect(patchButton).toBeVisible();
  const cardBox = await box(card);
  const buttonBox = await box(patchButton);
  expect(buttonBox.x + buttonBox.width).toBeGreaterThan(cardBox.x + cardBox.width - 40);
  expect(buttonBox.y + buttonBox.height).toBeGreaterThan(cardBox.y + cardBox.height - 40);
  await shots(page, 'library-details');

  // The actions that used to be buttons are in the row's "..." menu.
  await page.getByRole('button', { name: 'More actions' }).first().click();
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Save to my library' })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('A: Patch fixture opens the Add fixtures popup prefilled; it leaves the grid usable', async ({
  page,
}) => {
  await signIn(page);
  await page.getByRole('tab', { name: 'This venue' }).click();
  await page.getByLabel('Search', { exact: true }).fill('led par');
  await page
    .getByRole('list', { name: 'Fixture types in this venue' })
    .getByRole('button')
    .first()
    .click();
  const card = page.getByRole('region', { name: 'Fixture details', exact: true });
  await card.getByRole('combobox', { name: 'Channel configuration' }).selectOption({ index: 1 });
  await card.getByRole('button', { name: 'Patch fixture' }).click();

  const popup = page.getByRole('dialog', { name: 'Add fixtures' });
  await expect(popup).toBeVisible();
  // The type and the mode from the Library.
  await expect(popup).toContainText('Acme LED Par');
  await expect(popup.getByLabel('Mode')).toHaveValue('1');
  // It is not modal: the grid is still there to click.
  await expect(popup).toHaveAttribute('aria-modal', 'false');
  // The rest of the window is dimmed around the grid; the dim takes no clicks.
  const dim = page.getByTestId('add-fixtures-dim');
  await expect(dim).toHaveCSS('pointer-events', 'none');
  const grid = page.getByTestId('patch-grid');
  const gridBox = await box(grid);
  const popupBox = await box(popup);
  // Anchored to the right edge: only the grid's right edge (if any) is under it.
  expect(popupBox.x + popupBox.width).toBeGreaterThan(1366 - 40);
  const covered = Math.max(0, gridBox.x + gridBox.width - popupBox.x);
  expect(covered, 'grid area under the popup').toBeLessThan(gridBox.width * 0.2);
  await expect(cell(grid, 40)).toBeVisible();
  const hit = await cell(grid, 40).evaluate((el) => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
  });
  expect(hit).toBe(true);

  // Pending names on the grid, and the red field for an address that is taken, while it is open.
  const address = popup.getByLabel('Start address');
  await address.fill('21');
  await popup.getByLabel('How many').fill('3');
  const pending = grid.locator('[data-pending-label]');
  await expect(pending).toHaveCount(3);
  await expect(cell(grid, 21).locator('[data-pending-label]')).toContainText('LED Par');
  await shots(page, 'popup-pending');
  await address.fill('3');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(popup.getByRole('button', { name: /^Add \d+ fixtures?$/ })).toBeDisabled();
  await expect(cell(grid, 3)).toHaveAttribute('data-preview-bad', 'true');
  await shots(page, 'popup-overlap');

  // A click on a free cell of the grid sets the address of the open popup.
  await cell(grid, 60).click();
  await expect(address).toHaveValue('60');
  await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  await shots(page, 'popup');

  // Esc closes it and takes the outline off the grid.
  await popup.getByLabel('How many').focus();
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);
  await expect(pending).toHaveCount(0);
});

test('A: a double-click on a free address opens the popup there, and the toolbar button opens it too', async ({
  page,
}) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await cell(grid, 77).dblclick();
  const popup = page.getByRole('dialog', { name: 'Add fixtures' });
  await expect(popup).toBeVisible();
  // Nothing is chosen yet: the popup asks for a type, and remembers the address.
  await popup.getByRole('option', { name: /LED Par/ }).click();
  await expect(popup.getByLabel('Start address')).toHaveValue('77');
  await expect(cell(grid, 77)).toHaveAttribute('data-preview', 'true');
  await page.keyboard.press('Escape');
  await expect(popup).toHaveCount(0);

  // The toolbar button.
  await page.getByRole('button', { name: 'Add fixtures' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Add fixtures' })).toBeVisible();
  await page.getByTestId('add-fixtures-popup').getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('dialog', { name: 'Add fixtures' })).toHaveCount(0);
  await shots(page, 'patch-page');
});

test('C: Fixture Details: Delete bottom left, no Edit button, staged edits saved as one undo step', async ({
  page,
}) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('button', { name: /^1 Mover 1/ }).click();
  const details = page.getByTestId('fixture-details');
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Mover 1');
  await expect(details.getByRole('button', { name: /^Edit/ })).toHaveCount(0);

  // Delete is in the bottom bar, on the left, on the opposite side from Save.
  const del = details.getByTestId('fixture-details-delete');
  const delBox = await box(del);
  const saveBox = await box(details.getByTestId('fixture-details-save'));
  expect(delBox.x + delBox.width).toBeLessThan(saveBox.x);
  expect(Math.abs(delBox.y - saveBox.y)).toBeLessThan(8);

  const save = details.getByTestId('fixture-details-save');
  await expect(save).toBeDisabled();
  await expect(details.getByText('Unsaved changes')).toHaveCount(0);

  // Stage a name, number, mode and address change; nothing is sent until Save.
  const undoBefore = (await admin.request('GET', '/history', { schema: history })).undo.length;
  await details.getByLabel('Name').fill('Stage Left');
  await details.getByLabel('Number').fill('20');
  await details.getByLabel('Mode').selectOption({ index: 1 });
  await details.getByLabel('Address').fill('1.101');
  await expect(details.getByText('Unsaved changes')).toBeVisible();
  expect((await fixtureNamed('Stage Left'))?.name).toBeUndefined();
  expect((await admin.request('GET', '/history', { schema: history })).undo.length).toBe(
    undoBefore,
  );
  await shots(page, 'fixture-details-unsaved');

  await save.click();
  await expect(details.getByText('Unsaved changes')).toHaveCount(0);
  const moved = await fixtureNamed('Stage Left');
  expect(moved).toMatchObject({
    number: 20,
    modeId: parModes[1],
    patch: { universe: 1, address: 101 },
  });
  // ONE undo step for all four changes ...
  const after = await admin.request('GET', '/history', { schema: history });
  expect(after.undo.length).toBe(undoBefore + 1);
  // ... and undoing it puts all four back.
  await admin.rawCommand('undo', { steps: 1 });
  const restored = await fixtureNamed('Mover 1');
  expect(restored).toMatchObject({
    number: 1,
    modeId: parModes[0],
    patch: { universe: 1, address: 1 },
  });
});

test('C: inline validation, Revert, and a refused save stays unsaved', async ({ page }) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('button', { name: /^1 Mover 1/ }).click();
  const details = page.getByTestId('fixture-details');
  const number = details.getByLabel('Number');
  await number.fill('2');
  await expect(number).toHaveAttribute('aria-invalid', 'true');
  await expect(details).toContainText(/already used/i);
  await expect(details.getByTestId('fixture-details-save')).toBeDisabled();
  // Mover 2 is on 1.011-014: 1.012 sits on top of it.
  await number.fill('1');
  const address = details.getByLabel('Address');
  await address.fill('1.012');
  await expect(address).toHaveAttribute('aria-invalid', 'true');
  await expect(details).toContainText(/Overlaps with 2 Mover 2/);
  await shots(page, 'fixture-details-error');
  await details.getByRole('button', { name: 'Revert' }).click();
  await expect(address).toHaveValue('1.001');
  await expect(address).not.toHaveAttribute('aria-invalid', 'true');
  await expect(details.getByText('Unsaved changes')).toHaveCount(0);
});

test('C: leaving with unsaved changes asks Apply / Discard / Cancel', async ({ page }) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('button', { name: /^1 Mover 1/ }).click();
  const details = page.getByTestId('fixture-details');
  await details.getByLabel('Name').fill('Renamed');

  // Another fixture selected on the grid: Cancel keeps the fixture and puts the selection back.
  await grid.getByRole('button', { name: /^2 Mover 2/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Unsaved changes' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Discard' })).toBeVisible();
  await shots(page, 'fixture-details-leave');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(details.getByLabel('Name')).toHaveValue('Renamed');
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Mover 1');
  await expect(grid.getByRole('button', { name: /^1 Mover 1/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // Switching page asks too; Cancel stays on the Patch page.
  await page.getByTestId('page-tab-2d').click();
  await expect(page.getByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(/#\/patch/);
  await expect(page.getByTestId('patch-grid')).toBeVisible();

  // Closing the panel asks too.
  await dockTab(page, 'Fixture Details')
    .first()
    .getByRole('button', { name: 'Close panel' })
    .click();
  await expect(page.getByRole('dialog', { name: 'Unsaved changes' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(dockTab(page, 'Fixture Details').first()).toBeVisible();

  // Discard: the edit is dropped and the other fixture is shown; nothing was saved.
  await grid.getByRole('button', { name: /^2 Mover 2/ }).click();
  await page
    .getByRole('dialog', { name: 'Unsaved changes' })
    .getByRole('button', { name: 'Discard' })
    .click();
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Mover 2');
  expect(await fixtureNamed('Renamed')).toBeUndefined();

  // Apply: it is saved (one command), then the other fixture is shown.
  await details.getByLabel('Name').fill('Mover Two');
  await grid.getByRole('button', { name: /^1 Mover 1/ }).click();
  await page
    .getByRole('dialog', { name: 'Unsaved changes' })
    .getByRole('button', { name: 'Apply' })
    .click();
  await expect(details.getByRole('heading', { level: 2 })).toContainText('Mover 1');
  await expect.poll(async () => (await fixtureNamed('Mover Two'))?.number).toBe(2);
  // Cancel after a multi-selection is the same.
  await details.getByLabel('Name').fill('Mover One');
  await grid.getByRole('button', { name: /^1 Mover 1/ }).click({ modifiers: ['Control'] });
});

test('C: Delete asks first, then removes the fixture', async ({ page }) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await admin.rawCommand('fixture.add', {
    profileId: (
      await admin.request('GET', '/profiles', { schema: z.array(z.object({ id: z.string() })) })
    )[0]?.id,
    modeId: parModes[0],
    count: 1,
    name: 'Spare',
    universe: 1,
    startAddress: 300,
  });
  await grid.getByRole('button', { name: /Spare/ }).click();
  const details = page.getByTestId('fixture-details');
  await details.getByTestId('fixture-details-delete').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Spare');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect(await fixtureNamed('Spare')).toBeDefined();
  await details.getByTestId('fixture-details-delete').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect.poll(async () => await fixtureNamed('Spare')).toBeUndefined();
});
