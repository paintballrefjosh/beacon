import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { closeSettings, openSettings, setTheme } from './menu.js';
import { MockPco, sundayServiceTypes } from './pco-mock.js';

/**
 * M8 exit criterion (SPEC §16), Planning Center import in the browser: connect Planning Center
 * in the Integrations panel, run the import wizard on a 12-item Sunday plan, check the Cue Sheet
 * shows the cues with names and notes, then change the plan in Planning Center and run Sync
 * (the dry-run diff first, then apply).
 *
 * Planning Center is a local stand-in HTTP server in this process (127.0.0.1, any port; the
 * tests never contact the real API) that a dedicated Beacon server on the next-but-one port is
 * pointed at (`createServer({ pco: { baseUrl } })`), in a temp data directory.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 4;
const BASE = `http://127.0.0.1:${PORT}`;

const mock = new MockPco();
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  mock.serviceTypes = sundayServiceTypes();
  await mock.start();
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-pco-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
    pco: { baseUrl: mock.url },
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.listen();
  stopServer = async () => {
    await server.close();
    await mock.stop();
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
  await page.screenshot({ path: `${SHOTS}/m8w-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** A cell of the Cue Sheet grid (the link pickers hold the same names in hidden options). */
const cell = (page: Page, text: string) =>
  page
    .locator('[role="gridcell"][data-col="name"], [role="gridcell"][data-col="notes"]')
    .filter({ hasText: text });

test.describe.configure({ mode: 'serial' });

test('M8 exit: connect Planning Center, import a plan, change it, sync', async ({ page }) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Sunday',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });

  await page.goto('/');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  // ---- Connect Planning Center (the secret is typed once and never shown again) --------------
  await openSettings(page, 'Setup', /^Integrations/);
  await expect(page.getByText('Not connected to Planning Center.')).toBeVisible();
  await page.getByLabel('Application ID').fill(mock.appId);
  await page.getByLabel('Secret').fill(mock.secret);
  await shot(page, 'pco-connect-form');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText(`Configured as ${mock.appId}`)).toBeVisible();
  await expect(page.getByTestId('pco-last-test')).toContainText(
    `Test passed. Connected to ${mock.organization}`,
  );
  expect(await page.content()).not.toContain(mock.secret);
  await shot(page, 'pco-connected');
  await closeSettings(page);

  // ---- The wizard, from the Cuelists toolbar ------------------------------------------------
  await addPanel(page, /^Cuelists/);
  await page.getByRole('button', { name: 'Import from Planning Center' }).click();
  const wizard = page.getByRole('dialog', { name: 'Import from Planning Center' });
  const plan = wizard.getByRole('radio', { name: /Advent 1/ });
  await expect(plan).toContainText('12 items');
  await expect(plan).toContainText('Hope');
  await shot(page, 'pco-wizard-plans');
  await plan.click();
  await wizard.getByRole('button', { name: 'Next' }).click();

  await expect(wizard.getByRole('list', { name: 'Cues that will be created' })).toBeVisible();
  await expect(wizard.getByText('12 cues will be created')).toBeVisible();
  await expect(wizard.getByRole('radio', { name: /Blocked/ })).toBeChecked();
  await expect(wizard.getByRole('radio', { name: /Tracking/ })).not.toBeChecked();
  await shot(page, 'pco-wizard-options');
  await wizard.getByLabel(/Add the key to song names/).check();
  await wizard.getByRole('button', { name: 'Next' }).click();

  await wizard.getByLabel('Name').fill('Advent Sunday');
  await shot(page, 'pco-wizard-target');
  await wizard.getByRole('button', { name: 'Import 12 cues' }).click();
  await expect(wizard.getByTestId('pco-import-summary')).toContainText(
    'Created cuelist 1 "Advent Sunday" with 12 cues.',
  );
  await shot(page, 'pco-wizard-summary');
  await wizard.getByRole('button', { name: 'Open in Cue Sheet' }).click();

  // ---- The Cue Sheet: names, notes, links ---------------------------------------------------
  const rows = page.getByRole('row');
  await expect(rows.filter({ has: page.getByTestId('cue-pco-link') })).toHaveCount(12);
  await expect(cell(page, 'Amazing Grace (G)')).toBeVisible();
  await expect(cell(page, 'Welcome & Announcements')).toBeVisible();
  await expect(cell(page, '— Worship —')).toBeVisible();
  await expect(cell(page, 'Pastor Dave').first()).toBeVisible();
  await expect(cell(page, 'Lighting: Slow build to bridge')).toBeVisible();
  await expect(page.getByTestId('pco-badge').first()).toBeVisible();
  await shot(page, 'pco-cue-sheet');

  // The PCO pill is as tall as the Sync button beside it, with the same type size and weight.
  const pill = page.getByTestId('pco-badge').first();
  const sync = page.getByRole('button', { name: 'Sync', exact: true });
  const pillBox = (await pill.boundingBox())!;
  const syncBox = (await sync.boundingBox())!;
  expect(Math.abs(pillBox.height - syncBox.height)).toBeLessThanOrEqual(1);
  expect(pillBox.height).toBeGreaterThanOrEqual(32);
  const look = (node: typeof pill) =>
    node.evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.fontSize, style.fontWeight, style.paddingLeft, style.borderRadius];
    });
  expect(await look(pill)).toEqual(await look(sync));
  for (const theme of ['Light', 'Dim (stage)', 'Dark']) {
    await setTheme(page, theme);
    const themed = (await pill.boundingBox())!;
    expect(Math.abs(themed.height - syncBox.height)).toBeLessThanOrEqual(1);
    if (theme === 'Light') await shot(page, 'pco-cue-sheet-light');
  }

  // ---- Planning Center changes: a renamed item, new notes, a new item, a removed item -------
  const items = mock.plan('1001', '5001').items;
  const welcome = items.find((i) => i.id === '9003');
  if (!welcome) throw new Error('mock item missing');
  welcome.title = 'Welcome and Baptism';
  welcome.notes = [{ category: 'Lighting', content: 'Warm wash, baptistry spot' }];
  const index = items.findIndex((i) => i.id === '9010');
  items.splice(index, 1); // Sermon Video is gone
  items.push({
    id: '9013',
    title: 'Benediction',
    item_type: 'item',
    sequence: 13,
    length: 60,
  });

  // ---- Sync: dry-run diff first, then apply -------------------------------------------------
  await page.getByRole('tab', { name: 'Cuelists' }).click();
  await page.getByRole('button', { name: 'Sync Advent Sunday with Planning Center' }).click();
  const diff = page.getByRole('dialog');
  const view = diff.getByTestId('pco-sync-diff');
  await expect(view).toBeVisible();
  await expect(view.getByRole('region', { name: '1 new cue' })).toContainText('Benediction');
  await expect(view.getByRole('region', { name: '1 cue renamed or with new notes' })).toContainText(
    'Welcome and Baptism',
  );
  await expect(view.getByRole('region', { name: '1 cue no longer in the plan' })).toContainText(
    'Sermon Video',
  );
  await shot(page, 'pco-sync-diff');

  await diff.getByRole('button', { name: 'Apply changes' }).click();
  await expect(page.getByText(/Synced: 1 added, 1 updated, 1 removed\./)).toBeVisible();

  await page.getByRole('tab', { name: 'Cue Sheet' }).click();
  await expect(cell(page, 'Welcome and Baptism')).toBeVisible();
  await expect(cell(page, 'Benediction')).toBeVisible();
  await expect(cell(page, 'Warm wash, baptistry spot')).toBeVisible();
  // A cue with nothing recorded in it is deleted when its item leaves the plan.
  await expect(cell(page, 'Sermon Video')).toHaveCount(0);
  await shot(page, 'pco-cue-sheet-synced');

  // A second sync finds nothing to do.
  await page.getByRole('tab', { name: 'Cuelists' }).click();
  await page.getByRole('button', { name: 'Sync Advent Sunday with Planning Center' }).click();
  await expect(page.getByTestId('pco-sync-uptodate')).toBeVisible();
});
