import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import { VISTA_PATCH, buildVistaShow } from '../../server/test/vista-helpers.js';
import { pickMenuItem } from './menu.js';

/** File > Import from Vista… with a made-up show. Runs on its own server on E2E_PORT + 41. */

const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 41;
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-vista-'));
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

test.use({ baseURL: `http://127.0.0.1:${PORT}` });

const PAR = {
  format: 'beacon-fixture',
  version: 1,
  profile: {
    id: '01900000-0000-7000-8000-000000000001',
    manufacturer: 'Acme',
    model: 'Dim Par',
    shortName: 'Par',
    revision: '1',
    source: 'user',
    modes: [
      {
        id: '01900000-0000-7000-8000-000000000002',
        name: '1ch',
        footprint: 1,
        channels: [{ offset: 0, attribute: 'Dimmer' }],
      },
    ],
  },
};

test('a Vista show is imported as a new venue and show', async ({ page }) => {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await pickMenuItem(page, 'File', 'Import from Vista…');

  const dialog = page.getByRole('dialog', { name: 'Import from Vista' });
  await dialog.getByTestId('vista-show-file').setInputFiles({
    name: 'Sunday.v3s',
    mimeType: 'application/octet-stream',
    buffer: buildVistaShow(),
  });
  await dialog.getByTestId('vista-patch-file').setInputFiles({
    name: 'patch.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(VISTA_PATCH),
  });
  const importButton = dialog.getByRole('button', { name: 'Import', exact: true });
  await expect(dialog.getByText('Choose a fixture profile and mode for "Par".')).toBeVisible();
  await expect(importButton).toBeDisabled();

  await dialog.getByLabel('Fixture file for Par').setInputFiles({
    name: 'par.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(PAR)),
  });
  await expect(dialog.getByText('Fixtures: 2. Groups: 1. Cues: 2. Presets: 0.')).toBeVisible();
  await expect(importButton).toBeEnabled();
  await importButton.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Imported “Sunday”')).toBeVisible();
});
