import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/**
 * Selecting and deselecting on the Patch page:
 *  - there is no selection bar (the count is in the Patch toolbar and Fixture Details; Delete is
 *    in the Fixture Details bottom bar, on the left of Revert and Save);
 *  - Esc clears the selection (not while a dialog or a text field has it);
 *  - a click on blank space clears it: the panel's padding, the gaps and margins of the grid,
 *    the empty part of the list; not on tabs, buttons, headers or fixtures, and not at the end
 *    of a drag.
 * Screenshots (dark and light, `patchsel-` prefix) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 34.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 34;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-patch-select-'));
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
    const path = `${SHOTS}/patchsel-${name}-${value}.png`;
    if (target) await target.screenshot({ path });
    else await page.screenshot({ path });
  }
  await theme('dark');
}

async function seed(): Promise<void> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Select Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'LED Par',
    shortName: 'LED Par',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: 'Standard',
        footprint: 4,
        channels: ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
          offset,
          attribute,
        })),
      },
    ],
  };
  await client.rawCommand('profile.add', profile);
  for (const [name, startAddress] of [
    ['Par 1', 1],
    ['Par 2', 11],
    ['Par 3', 21],
  ] as const) {
    await client.rawCommand('fixture.add', {
      profileId: profile.id,
      modeId: profile.modes[0]?.id,
      count: 1,
      name,
      universe: 1,
      startAddress,
    });
  }
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/#/patch');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('patch-grid')).toBeVisible();
}

const toolbar = (page: Page): Locator => page.getByRole('toolbar', { name: 'Patch tools' });

/** Select Par 1 and Par 2 on the grid. */
async function selectTwo(page: Page): Promise<void> {
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('button', { name: /^1 Par 1/ }).click();
  await page.keyboard.down('Control');
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  await page.keyboard.up('Control');
  await expect(toolbar(page)).toContainText('2 selected');
}

/** Click a point of an element, offset from its top-left corner (a negative offset: from the far edge). */
async function clickAt(page: Page, locator: Locator, dx: number, dy: number): Promise<void> {
  const b = await locator.boundingBox();
  if (!b) throw new Error('not on screen');
  await page.mouse.click(
    dx >= 0 ? b.x + dx : b.x + b.width + dx,
    dy >= 0 ? b.y + dy : b.y + b.height + dy,
  );
}

test('no selection bar: the count, Delete and Clear live elsewhere', async ({ page }) => {
  await seed();
  await signIn(page);
  await selectTwo(page);

  await expect(page.getByTestId('patch-selection-bar')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Delete selected' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Re-address…' })).toHaveCount(0);
  // The status line under the tabs keeps showing the universe summary.
  await expect(page.getByTestId('patch-universe-summary')).toBeVisible();
  await shots(page, 'selection-no-bar');

  // The count: in the Patch toolbar and in the Fixture Details title (with its Clear button).
  await expect(toolbar(page)).toContainText('3 fixtures · 2 selected');
  const details = page.getByTestId('fixture-details-multi');
  await expect(details.getByRole('heading', { level: 2 })).toHaveText('2 fixtures selected');
  // Re-addressing several fixtures: the toolbar's "Patch selected…".
  await toolbar(page).getByRole('button', { name: 'Patch selected…' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  // Esc closed the dialog only; the selection is still there.
  await expect(toolbar(page)).toContainText('2 selected');
  await details.getByRole('button', { name: 'Clear selection' }).click();
  await expect(toolbar(page)).toContainText('0 selected');
});

test('Fixture Details: Delete is in the bottom bar, on the left of Revert and Save', async ({
  page,
}) => {
  await signIn(page);
  await page
    .getByTestId('patch-grid')
    .getByRole('button', { name: /^3 Par 3/ })
    .click();
  const details = page.getByTestId('fixture-details');
  const footer = details.getByTestId('fixture-details-footer');
  const del = footer.getByRole('button', { name: 'Delete' });
  await expect(del).toBeVisible();
  await expect(details.locator('header').getByRole('button', { name: 'Delete' })).toHaveCount(0);

  const d = (await del.boundingBox())!;
  const revert = (await footer.getByRole('button', { name: 'Revert' }).boundingBox())!;
  const save = (await footer.getByRole('button', { name: 'Save' }).boundingBox())!;
  expect(d.x + d.width).toBeLessThan(revert.x);
  expect(revert.x + revert.width).toBeLessThan(save.x);
  expect(Math.abs(d.y - save.y)).toBeLessThan(8);
  await shots(page, 'details-bottom-bar', details);

  // It still confirms first; Cancel keeps the fixture.
  await del.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('3 Par 3');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(
    page.getByTestId('patch-grid').getByRole('button', { name: /^3 Par 3/ }),
  ).toBeVisible();
});

test('Esc deselects, unless a dialog or a text field has it', async ({ page }) => {
  await signIn(page);
  const grid = page.getByTestId('patch-grid');
  await grid.getByRole('button', { name: /^1 Par 1/ }).click();
  await expect(toolbar(page)).toContainText('1 selected');

  // A text field keeps its own Escape.
  const name = page.getByTestId('fixture-details').getByLabel('Name');
  await name.focus();
  await page.keyboard.press('Escape');
  await expect(toolbar(page)).toContainText('1 selected');

  // The delete confirmation closes first.
  await page.getByTestId('fixture-details-delete').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(toolbar(page)).toContainText('1 selected');

  // Focus on a toolbar button (not on the grid): Esc still deselects.
  await toolbar(page).getByRole('button', { name: 'Add fixtures' }).focus();
  await page.keyboard.press('Escape');
  await expect(toolbar(page)).toContainText('0 selected');

  // And with the List view, focus in the table.
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  await expect(toolbar(page)).toContainText('1 selected');
  await page.keyboard.press('Escape');
  await expect(toolbar(page)).toContainText('0 selected');
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'Grid' }).click();
});

test('a click on blank space deselects, in the grid', async ({ page }) => {
  await signIn(page);
  const panel = page.getByTestId('patch-panel');
  const grid = page.getByTestId('patch-grid');
  const tabpanel = grid.getByRole('tabpanel');

  // Not on controls or headers: a tab, the status line's text, a toolbar button.
  await grid.getByRole('button', { name: /^1 Par 1/ }).click();
  await expect(toolbar(page)).toContainText('1 selected');
  await grid.getByRole('tab', { name: /Universe 1/ }).click();
  await page.getByTestId('patch-universe-summary').click();
  await toolbar(page).getByRole('button', { name: 'Undo' }).click({ force: true });
  await expect(toolbar(page)).toContainText('1 selected');

  // A free address (as before).
  await tabpanel.locator('[data-address="300"]').click();
  await expect(toolbar(page)).toContainText('0 selected');

  // The gap between two cells (the 2px gutter of the grid).
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  const a = (await tabpanel.locator('[data-address="100"]').boundingBox())!;
  const b = (await tabpanel.locator('[data-address="101"]').boundingBox())!;
  await page.mouse.click((a.x + a.width + b.x) / 2, a.y + a.height / 2);
  await expect(toolbar(page)).toContainText('0 selected');

  // The padding around the cells, inside the scroll area.
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  await expect(toolbar(page)).toContainText('1 selected');
  const scroll = tabpanel.locator('xpath=..');
  await clickAt(page, scroll, 3, 3);
  await expect(toolbar(page)).toContainText('0 selected');

  // The panel's own padding.
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  await expect(toolbar(page)).toContainText('1 selected');
  await clickAt(page, panel, 4, 4);
  await expect(toolbar(page)).toContainText('0 selected');

  // The end of a drag that began on blank space does not deselect.
  await grid.getByRole('button', { name: /^2 Par 2/ }).click();
  const box = (await panel.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 4, { steps: 5 });
  await page.mouse.up();
  await expect(toolbar(page)).toContainText('1 selected');
});

test('a click on blank space deselects, in the list', async ({ page }) => {
  await signIn(page);
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  const table = page.getByRole('grid', { name: 'Fixtures' });
  const row = table.locator('[role="row"][data-number="2"]');
  await row.click();
  await expect(toolbar(page)).toContainText('1 selected');
  await shots(page, 'list-selected');

  // A column heading is not blank.
  await table.getByRole('columnheader', { name: 'Name' }).click();
  await expect(toolbar(page)).toContainText('1 selected');

  // The empty space under the last row.
  await clickAt(page, table, 40, -20);
  await expect(toolbar(page)).toContainText('0 selected');

  // The panel's padding beside the table.
  await row.click();
  await expect(toolbar(page)).toContainText('1 selected');
  await clickAt(page, page.getByTestId('patch-panel'), 4, 200);
  await expect(toolbar(page)).toContainText('0 selected');
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'Grid' }).click();
});
