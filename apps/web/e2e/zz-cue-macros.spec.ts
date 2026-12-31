import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { cuelistTab } from './dock.js';
import { closeSettings, openSettings } from './menu.js';

/**
 * Macros of a connected app on a cue: the app offers them, one is picked in the cue's Edit dialog,
 * GO runs it, and an app that is away is reported. The cuelist setting for Back and direct starts and
 * the app's direction are changed where a person would. Own server on E2E_PORT + 42.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 42;
const BASE = `http://127.0.0.1:${PORT}`;

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let stopServer: (() => Promise<void>) | undefined;
let token = '';
let cuelistId = '';

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-macros-'));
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
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const id = async (command: string, input: unknown) =>
    ((await client.rawCommand(command, input)) as { id: string }).id;
  const venueId = await id('venue.create', { name: 'Chapel' });
  await client.rawCommand('show.open', { showId: await id('show.create', { name: 'S', venueId }) });
  cuelistId = await id('cuelist.create', { name: 'Worship Set' });
  for (const name of ['Intro', 'Song']) await id('cue.create', { cuelistId, name });
  token = (
    (await client.rawCommand('token.create', { name: 'Slides', role: 'operator' })) as {
      secret: string;
    }
  ).secret;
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
    await page.screenshot({ path: `${SHOTS}/macros-${name}-${theme}.png` });
  }
}

/** The slides app: offers two macros and notes which ones it is asked for. */
async function connectApp(): Promise<{ ran: string[]; close: () => void }> {
  const answer = await fetch(`${BASE}/api/v1/commands/app.announce`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      macros: [
        { id: 'next', name: 'Next slide' },
        { id: 'logo', name: 'Show logo' },
        { id: 'v1', name: 'Amazing Grace - Verse 1', group: 'Amazing Grace', image: PICTURE },
        { id: 'old', name: 'Be Thou My Vision - Verse 1', available: false },
      ],
    }),
  });
  expect(answer.status).toBe(200);
  const socket = new WebSocket(`${BASE.replace('http', 'ws')}/api/v1/ws?token=${token}`);
  const ran: string[] = [];
  await new Promise<void>((resolve) => {
    socket.onopen = () =>
      socket.send(JSON.stringify({ type: 'subscribe', id: 's', topics: ['macros'] }));
    socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as { type: string; data?: { name: string } };
      if (message.type === 'event' && message.data) ran.push(message.data.name);
      else resolve();
    };
  });
  return { ran, close: () => socket.close() };
}

test('a cue runs a macro of a connected app', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const play = (command: string, input: object = {}) =>
    admin.rawCommand(command, { cuelistId, ...input });

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^Cuelists/ }).click();
  await cuelistTab(page, 'Worship Set').click();

  // ---- the app appears on the Integrations page ------------------------------------------------
  await openSettings(page, 'Setup', /^Integrations/);
  await page.getByRole('tab', { name: 'Apps', exact: true }).click();
  await expect(page.getByText('No app has connected yet.')).toBeVisible();
  const app = await connectApp();
  const appRow = page.getByTestId('app-row-Slides');
  await expect(appRow).toContainText('Connected');
  await expect(appRow.getByLabel('Direction for Slides')).toHaveValue('both');
  await shots(page, 'apps');
  await closeSettings(page);

  // ---- put a macro on cue 1 -------------------------------------------------------------------
  const dialog = page.getByRole('dialog', { name: /^Edit cue/ });
  const openCue = async (n: string) => {
    const cell = page.locator(`[role="row"][data-number="${n}"] [data-col="name"]`);
    await cell.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Edit…/ }).click();
    await dialog.getByRole('tab', { name: 'Macros' }).click();
  };
  await openCue('1');
  await expect(dialog).toContainText('This cue runs no macros.');
  const found = dialog.getByRole('group', { name: 'Macros to add' }).getByRole('button');
  await expect(found).toHaveCount(4);
  await expect(dialog.getByRole('heading', { name: 'Slides · Amazing Grace' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Be Thou/ })).toBeDisabled();
  await shots(page, 'picker');
  await found.filter({ hasText: 'Next slide' }).click();
  await dialog.getByLabel('Add a macro').fill('logo show');
  await expect(found).toHaveCount(1);
  await dialog.getByLabel('Add a macro').press('Enter');
  await expect(dialog).toContainText('No macro matches.');
  await dialog.getByLabel('Add a macro').fill('');
  await expect(found).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Remove Next slide' }).click();
  await expect(dialog.getByRole('list', { name: 'Macros' })).toContainText('Show logo');
  await shots(page, 'dialog');
  await dialog.getByRole('button', { name: 'OK', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // ---- GO runs it; a direct start only once the cuelist says so ------------------------------------
  await play('cuelist.go');
  await expect.poll(() => app.ran).toEqual(['Show logo']);
  await play('cuelist.jump', { cueNumber: '2' });
  await play('cuelist.jump', { cueNumber: '1' });
  await page.waitForTimeout(300);
  expect(app.ran).toHaveLength(1);

  await cuelistTab(page, 'Worship Set').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /settings/i }).click();
  const settings = page.getByRole('dialog', { name: /Worship Set/ });
  const direct = settings.getByLabel('Run macros on Back and when a cue is started directly');
  await expect(direct).not.toBeChecked();
  await direct.check();
  await direct.scrollIntoViewIfNeeded();
  await shots(page, 'cuelist');
  await settings.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(settings).toHaveCount(0);
  await play('cuelist.jump', { cueNumber: '1' });
  await expect.poll(() => app.ran).toEqual(['Show logo', 'Show logo']);

  // ---- the app is away: the cue plays and Beacon says what did not run ------------------------------
  app.close();
  await openCue('1');
  await expect(dialog.getByRole('list', { name: 'Macros' })).toContainText('Not connected');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await play('cuelist.jump', { cueNumber: '1' });
  await expect(
    page.getByText('Cue 1 Intro: Slides is not connected, so this did not run: Show logo'),
  ).toBeVisible();
  await shots(page, 'missed');
});
