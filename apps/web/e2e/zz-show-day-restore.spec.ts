import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { seedService } from './m4-seed.js';
import { MockPco, sundayServiceTypes } from './pco-mock.js';

/**
 * Show day, automatic restore points: the first GO of a service saves the show ("Before service"),
 * Planning Center imports save it too ("Before Planning Center import"), and the Shows panel
 * offers "Restore to before this morning" with a confirmation that says what is lost. Restoring
 * saves the current show first, so it can be undone. Planning Center is a local stand-in server:
 * the tests never contact the real API. Screenshots (dark and light) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 18;
const BASE = `http://127.0.0.1:${PORT}`;

const mock = new MockPco();
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  mock.serviceTypes = sundayServiceTypes();
  await mock.start();
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-showday-restore-'));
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
  // Switch theme in the page itself: the View menu is out of reach while a dialog is open.
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    await page.screenshot({ path: `${SHOTS}/showday-${name}-${value}.png` });
  }
  await theme('dark');
}

const snapshotsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    kind: z.string(),
    reason: z.string().optional(),
  }),
);
const cuelistsSchema = z.array(z.object({ name: z.string() }));

const snapshotsOf = (client: BeaconClient) =>
  client.request('GET', '/snapshots', { schema: snapshotsSchema });
const cuelistNames = async (client: BeaconClient) =>
  (await client.request('GET', '/cuelists', { schema: cuelistsSchema })).map((l) => l.name);

test('a service saves the show, and the Shows panel puts it back', async ({ page }) => {
  test.setTimeout(180_000);
  const { client, cuelistId } = await seedService(BASE);
  expect((await snapshotsOf(client)).filter((s) => s.kind === 'auto')).toEqual([]);

  // The first GO of the service takes the restore point (in the background, GO is not delayed).
  await client.rawCommand('cuelist.go', { cuelistId });
  await expect
    .poll(async () => (await snapshotsOf(client)).filter((s) => s.reason === 'service').length)
    .toBe(1);
  const [point] = (await snapshotsOf(client)).filter((s) => s.reason === 'service');
  expect(point?.name).toMatch(/^Before service · [A-Z][a-z]{2} \d{1,2}:\d{2} (AM|PM)$/);
  // More GOs during the service take nothing more.
  await client.rawCommand('cuelist.go', { cuelistId });
  await client.rawCommand('cuelist.go', { cuelistId });
  expect((await snapshotsOf(client)).filter((s) => s.reason === 'service')).toHaveLength(1);

  // Something goes wrong during the service: a cuelist nobody wanted.
  await client.rawCommand('cuelist.create', { name: 'Oops' });
  expect(await cuelistNames(client)).toContain('Oops');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^Shows/ }).click();

  // The most recent "before service" restore point is the first thing in the Shows panel.
  const card = page.getByTestId('restore-featured');
  await expect(card).toBeVisible();
  const headline = card.getByRole('heading');
  await expect(headline).toHaveText(/^Restore to before this (morning|afternoon|evening)$/);
  await expect(page.getByTestId('snapshot-list')).toContainText('Before service ·');
  await shot(page, 'restore-card');

  // It asks first, and says what is lost and that the current show is saved first.
  await card.getByRole('button', { name: /^Restore to before this/ }).click();
  const dialog = page.getByRole('dialog', { name: /^Restore the show to Before service/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Everything changed in it since then is replaced');
  await expect(dialog).toContainText('Beacon first saves the show as it is now');
  expect(await cuelistNames(client)).toContain('Oops');
  await shot(page, 'restore-confirm');
  await dialog.getByRole('button', { name: 'Restore the show' }).click();
  await expect(page.getByText(/The version before is saved as/)).toBeVisible();

  // The show is back as it was at the start of the service ...
  await expect.poll(() => cuelistNames(client)).not.toContain('Oops');
  expect(await cuelistNames(client)).toContain('Sunday Morning');
  // ... and the show as it was just before the restore is kept, so this can be undone.
  const safety = (await snapshotsOf(client)).find((s) => s.reason === 'restore');
  expect(safety?.name).toBe(`Before restoring "${point?.name}"`);
  await client.rawCommand('snapshot.restore', { snapshotId: safety?.id });
  expect(await cuelistNames(client)).toContain('Oops');
});

test('a Planning Center import saves the show first', async ({ page }) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  await client.rawCommand('pco.configure', { appId: mock.appId, secret: mock.secret });
  const before = (await snapshotsOf(client)).filter((s) => s.reason === 'import').length;
  await client.rawCommand('pco.importPlan', {
    serviceTypeId: '1001',
    planId: '5001',
    target: { newCuelist: { name: 'From Planning Center' } },
    options: {},
  });
  const points = (await snapshotsOf(client)).filter((s) => s.reason === 'import');
  expect(points).toHaveLength(before + 1);
  expect(points[0]?.name).toBe('Before Planning Center import');
  expect(await cuelistNames(client)).toContain('From Planning Center');

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^Shows/ }).click();
  await expect(page.getByTestId('snapshot-list')).toContainText('Before Planning Center import');
  await shot(page, 'restore-list');
});
