import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { BASE } from './m4-seed.js';
import { pickMenuItem } from './menu.js';

/**
 * M7: the Control surfaces panel against the real server. Skips when the server has no
 * `/surfaces` API yet. With fake MIDI ports (the server's dev option) it adds a surface on the
 * APC mini port and applies the "Cuelist playback" preset; when MIDI is unavailable it checks
 * the explanation instead.
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m7w-${name}.png` });
}

interface Ports {
  midi: { available: boolean; error?: string; inputs: string[]; outputs: string[] };
  osc: { available: boolean };
}

async function adminClient(): Promise<BeaconClient> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  return client;
}

async function getPorts(client: BeaconClient): Promise<Ports | null> {
  try {
    return await client.surfacePorts();
  } catch {
    return null;
  }
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test.afterEach(async () => {
  const client = await adminClient();
  const surfaces = (await client.listSurfaces().catch(() => [])) as {
    id: string;
    name: string;
  }[];
  for (const surface of surfaces) {
    if (surface.name.startsWith('e2e ')) {
      await client.rawCommand('surface.delete', { surfaceId: surface.id }).catch(() => undefined);
    }
  }
});

test('add a MIDI surface and apply the APC mini preset', async ({ page }) => {
  const client = await adminClient();
  const ports = await getPorts(client);
  test.skip(ports === null, 'the server has no /surfaces API yet');
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page);
  // Setup > Control surfaces goes to the Consoles page, where the manager now lives.
  await pickMenuItem(page, 'Setup', /Control surfaces/);
  await expect(page.getByTestId('page-consoles')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add surface' })).toBeVisible();

  if (!ports?.midi.available) {
    await expect(page.getByTestId('midi-unavailable')).toContainText(
      'MIDI is not available on this server',
    );
    await shot(page, 'surfaces-midi-unavailable');
    return;
  }
  const input = ports.midi.inputs.find((name) => /apc mini/i.test(name)) ?? ports.midi.inputs[0];
  test.skip(input === undefined, 'the server exposes no MIDI input ports');

  await page.getByRole('button', { name: 'Add surface' }).click();
  // Dialogs of the manager open over the page; the newest one is last.
  const dialog = page.getByRole('dialog').last();
  await dialog.getByLabel('MIDI input port').selectOption(input as string);
  await dialog.getByLabel('Name').fill('e2e APC');
  await shot(page, 'surfaces-add');
  await dialog.getByRole('button', { name: 'Add surface' }).click();

  // A surface with a template opens the preset dialog; otherwise open it from the detail view.
  const presetDialog = page.getByRole('dialog').last();
  const opened = await presetDialog
    .getByText(/Apply a preset to/)
    .waitFor({ timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  if (!opened) {
    await page.getByRole('button', { name: 'Apply preset…' }).click();
    await presetDialog.getByLabel('Template').selectOption('akai-apc-mini-mk2');
  }
  await expect(presetDialog.getByTestId('preset-summary')).toContainText(
    'mappings will be created',
  );
  await shot(page, 'surfaces-preset');
  await presetDialog.getByRole('button', { name: 'Add mappings' }).click();

  await expect(page.getByTestId('surface-detail').getByRole('table')).toBeVisible();
  const surfaces = (await client.listSurfaces()) as unknown as {
    name: string;
    bindings: unknown[];
  }[];
  const made = surfaces.find((surface) => surface.name === 'e2e APC');
  expect(made?.bindings.length ?? 0).toBeGreaterThan(20);
  await shot(page, 'surfaces-bound');
});
