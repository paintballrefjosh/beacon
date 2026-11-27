import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { closeSettings, openSettings, settingsWindow } from './menu.js';

/**
 * Auto-save: an Admin turns on "After 5 changes" in Settings, five cue edits later the Shows panel
 * lists an "Auto-save" snapshot (tagged "Auto"), and the settings are still there after a reload.
 * It runs its own server. Screenshots of the settings section (dark and light) when E2E_SHOTS is
 * set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 27;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-autosave-'));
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

test.use({ baseURL: BASE });

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const value of ['dark', 'light']) {
    await page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
    await page.screenshot({ path: `${SHOTS}/autosave-${name}-${value}.png` });
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

const snapshotsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), kind: z.string(), reason: z.string().optional() }),
);
const idSchema = z.object({ id: z.string() });

test('Settings: Auto-save after 5 changes takes an Auto-save, and the settings persist', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = idSchema.parse(await client.rawCommand('venue.create', { name: 'Hall' }));
  const show = idSchema.parse(
    await client.rawCommand('show.create', { name: 'Sunday', venueId: venue.id }),
  );
  await client.rawCommand('show.open', { showId: show.id });
  const list = idSchema.parse(await client.rawCommand('cuelist.create', { name: 'Service' }));
  const cues: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const cue = idSchema.parse(
      await client.rawCommand('cue.create', { cuelistId: list.id, number: String(i) }),
    );
    cues.push(cue.id);
  }
  const autoSaves = async () =>
    (await client.request('GET', '/snapshots', { schema: snapshotsSchema })).filter(
      (s) => s.reason === 'auto',
    );
  expect(await autoSaves()).toEqual([]);

  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  await openSettings(page, 'Setup', /^General settings/);
  const window = settingsWindow(page);
  const autosave = window.getByRole('region', { name: 'Auto-save' });
  const restore = window.getByRole('region', { name: 'Restore points' });
  await expect(autosave.getByLabel('Take automatic snapshots')).toBeChecked();
  await expect(autosave.getByLabel('Every (minutes)')).toHaveValue('30');
  await expect(autosave.getByLabel('Only if something changed')).toBeChecked();
  await expect(autosave.getByLabel('Auto-save after a number of changes')).not.toBeChecked();
  await expect(autosave.getByLabel('Keep the last (Auto-saves)')).toHaveValue('48');
  await expect(restore.getByLabel('When Show Lock is turned on')).toBeChecked();
  await expect(restore.getByLabel('Quiet spell before a service starts (hours)')).toHaveValue('2');

  // A bad number is reported next to the field, and nothing is saved.
  await autosave.getByLabel('Auto-save after a number of changes').check();
  await autosave.getByLabel('After (changes)').fill('3');
  await window.getByRole('button', { name: 'Save settings' }).click();
  await expect(window.getByText('Use a whole number from 5 to 10000.')).toBeVisible();

  await autosave.getByLabel('After (changes)').fill('5');
  await autosave.scrollIntoViewIfNeeded();
  await window.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await autosave.scrollIntoViewIfNeeded();
  await shot(page, 'settings');
  await restore.scrollIntoViewIfNeeded();
  await restore.getByLabel('Before a Planning Center import').scrollIntoViewIfNeeded();
  await shot(page, 'settings-restore-points');

  // They are stored, and still there after a reload.
  const stored = await client.getSettings();
  expect(stored['autosave.changesEnabled']).toBe(true);
  expect(stored['autosave.changes']).toBe(5);
  await page.reload();
  // The session cookie survives the reload: no sign-in.
  await expect(page.getByRole('menubar')).toBeVisible();
  await openSettings(page, 'Setup', /^General settings/);
  await expect(
    settingsWindow(page).getByLabel('Auto-save after a number of changes'),
  ).toBeChecked();
  await expect(settingsWindow(page).getByLabel('After (changes)')).toHaveValue('5');
  await closeSettings(page);

  // Opening the show starts the count at 0: four edits take nothing, the fifth takes an Auto-save.
  await client.rawCommand('show.open', { showId: show.id });
  for (let i = 0; i < 4; i++) {
    await client.rawCommand('cue.update', { cueId: cues[i], name: `Edited ${i + 1}` });
  }
  await page.waitForTimeout(500);
  expect(await autoSaves()).toEqual([]);
  await client.rawCommand('cue.update', { cueId: cues[4], name: 'Edited 5' });
  await expect.poll(async () => (await autoSaves()).length).toBe(1);

  // The Shows panel lists it with its "Auto" tag.
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^Shows/ }).click();
  const snapshots = page.getByTestId('snapshot-list');
  await expect(snapshots).toContainText(/Auto-save · [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)/);
  await expect(snapshots.getByText('Auto', { exact: true })).toBeVisible();
  await shot(page, 'shows-list');
});
