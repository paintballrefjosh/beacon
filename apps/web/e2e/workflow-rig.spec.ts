import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const SHOTS = process.env['E2E_SHOTS'];
const QXF = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/fixtures/test/fixtures/qlcplus/chauvet-corepar-40-usb.qxf',
);

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/b1-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/**
 * Rig workflow: import a fixture file, add fixtures to the patch, edit an address inline and
 * test the profile on a "light" (the FakeEngine records the forced DMX slots).
 */
test('admin imports a fixture, patches it, edits the address and live-tests the profile', async ({
  page,
}) => {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();

  // A show with a venue to patch into.
  await page.getByRole('button', { name: 'New show' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Rig Night');
  // The first test of a run has no venue yet; later ones reuse the existing one.
  const newVenue = page.getByLabel('New venue name');
  if (await newVenue.isVisible()) await newVenue.fill('Main Sanctuary');
  await page.getByRole('button', { name: 'Create show' }).click();
  const row = page.getByTestId('show-row-Rig Night');
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Open' }).click();
  await expect(page.getByText('Rig Night').first()).toBeVisible();

  // Patch starts empty, with a friendly call to action.
  await addPanel(page, /^Patch/);
  await expect(page.getByText(/No fixtures yet/)).toBeVisible();
  await shot(page, 'patch-empty');

  // Import a QLC+ fixture file into the venue from the Fixture Library.
  await addPanel(page, /^Fixture Library/);
  await page.getByRole('button', { name: 'Import fixture file…' }).click();
  await page.getByTestId('import-file-input').setInputFiles(QXF);
  await expect(page.getByText(/was read as a QLC\+ file/)).toBeVisible();
  await shot(page, 'library-import-preview');
  await page.getByRole('button', { name: 'Add to this venue' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await shot(page, 'library');

  // Back to Patch: add four fixtures with a live preview of the addresses.
  await page.getByRole('tab', { name: 'Patch' }).click();
  await page.getByRole('button', { name: 'Add fixtures' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('option', { name: /COREpar 40/i }).click();
  await dialog.getByLabel('How many').fill('4');
  await expect(dialog.getByRole('region', { name: 'Preview' }).getByRole('row')).toHaveCount(5);
  await shot(page, 'add-fixtures');
  await dialog.getByRole('button', { name: 'Add 4 fixtures' }).click();
  await expect(dialog).toHaveCount(0);
  // The spreadsheet (List) view is where the addresses are edited in place.
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'COREpar 40 USB 1' }).first()).toBeVisible();

  // Select a row with the keyboard and edit the address of the second one inline.
  const second = page.getByRole('row').filter({ hasText: /COREpar 40 USB 2/ });
  await second.getByRole('gridcell').nth(3).dblclick();
  await page.getByRole('textbox', { name: /Edit Address/ }).fill('2.045');
  await page.keyboard.press('Enter');
  await expect(second.getByText('2.045')).toBeVisible();
  await second.click();
  await shot(page, 'patch-table');

  // An address that overlaps another fixture is explained next to the cell, not silently applied.
  const third = page.getByRole('row').filter({ hasText: /COREpar 40 USB 3/ });
  await third.getByRole('gridcell').nth(3).dblclick();
  await page.getByRole('textbox', { name: /Edit Address/ }).fill('1.001');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'would overlap' })).toBeVisible();
  await shot(page, 'patch-overlap');
  await page.keyboard.press('Escape');

  // Profile Editor: open the venue's fixture type and run the live test.
  await addPanel(page, /^Profile Editor/);
  await page.getByRole('combobox', { name: 'Fixture type' }).selectOption({ index: 1 });
  await expect(page.getByLabel('Model')).toHaveValue(/COREpar 40/i);
  await page.getByLabel('Fixture to test').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Start live test' }).click();
  const fader = page.getByRole('slider').first();
  await fader.focus();
  await page.keyboard.press('End');
  await expect(page.getByText(/Sending to universe/)).toBeVisible();
  await shot(page, 'profile-editor-live-test');
  await page.getByRole('button', { name: 'Stop and release' }).click();
  await expect(page.getByRole('button', { name: 'Start live test' })).toBeVisible();
});
