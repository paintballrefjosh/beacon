import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { closeSettings, openSettings, settingsWindow } from './menu.js';

/**
 * Backups: an Admin sets a folder, backs up now, sees the backup listed, and is told when the
 * folder goes away. Then two snapshots are deleted in the Shows panel. Own server on
 * E2E_PORT + 43. Screenshots when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 43;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;
let folder = '';

test.beforeAll(async () => {
  const root = mkdtempSync(join(tmpdir(), 'beacon-e2e-backups-'));
  folder = join(root, 'usb');
  mkdirSync(folder);
  const server = createServer({
    dataDir: join(root, 'data'),
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'error',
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
    rmSync(root, { recursive: true, force: true });
  };
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const id = async (command: string, input: unknown) =>
    ((await client.rawCommand(command, input)) as { id: string }).id;
  const venueId = await id('venue.create', { name: 'Chapel' });
  const showId = await id('show.create', { name: 'Sunday', venueId });
  await client.rawCommand('show.open', { showId });
  for (const name of ['One', 'Two', 'Three']) await id('snapshot.create', { name });
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE });

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, theme);
    await page.screenshot({ path: `${SHOTS}/backups-${name}-${theme}.png` });
  }
}

test('backs up to a folder, and deletes snapshots', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  // ---- set it up ------------------------------------------------------------------------------
  await openSettings(page, 'Setup', 'Backups');
  const win = settingsWindow(page);
  const save = win.getByRole('button', { name: 'Save settings', exact: true });
  const now = win.getByRole('button', { name: 'Back up now' });
  await expect(now).toBeDisabled();
  await win.getByLabel('Make a backup every day').check();
  await expect(win.getByText('Enter the folder first')).toBeVisible();
  await expect(save).toBeDisabled();
  await win.getByLabel('Folder', { exact: true }).fill(folder);
  await win.getByLabel('Time', { exact: true }).fill('04:30');
  await expect(win.getByText('Save your changes first')).toBeVisible();
  await save.click();
  await expect(win.getByTestId('backup-last')).toContainText('No backup has been made');

  // ---- back up now ----------------------------------------------------------------------------
  await now.click();
  await expect(win.getByTestId('backup-list').locator('tbody tr')).toHaveCount(1);
  await expect(win.getByTestId('backup-last')).toContainText(/Last backup: .* Next: .*4:30/);
  await expect(win.getByText('This folder is on the same drive as Beacon.')).toBeVisible();
  const made = readdirSync(folder).find((name) => name.startsWith('Beacon ')) ?? '';
  expect(readdirSync(join(folder, made, 'Shows'))).toEqual(['Sunday.beaconshow']);
  await shots(page, 'made');

  // ---- the drive goes away ----------------------------------------------------------------------
  renameSync(folder, `${folder}-unplugged`);
  await now.click();
  await expect(win.getByRole('alert')).toContainText('The folder was not found.');
  await shots(page, 'missing');
  renameSync(`${folder}-unplugged`, folder);
  await now.click();
  await expect(win.getByTestId('backup-list').locator('tbody tr')).toHaveCount(2);
  await expect(win.getByRole('alert')).toHaveCount(0);
  await closeSettings(page);

  // ---- delete snapshots -------------------------------------------------------------------------
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^Shows/ }).click();
  const list = page.getByTestId('snapshot-list');
  await list.getByLabel('Select One').check();
  await list.getByLabel('Select Two').check();
  await page.getByRole('button', { name: 'Delete 2 snapshots…' }).click();
  await shots(page, 'delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(list.locator('tbody tr')).toHaveCount(1);
  await expect(list).toContainText('Three');
});
