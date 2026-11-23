import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import { z } from 'zod';
import type { Page } from '@playwright/test';
import { BASE } from './m4-seed.js';

/**
 * M7: the RDM panel against the real server and a simulated line (`BEACON_SIM_RDM=<n>`, which
 * `e2e/start-server.mjs` sets). Skips when the server has no `/rdm` API or no simulated line.
 * Discovers the devices, identifies one, re-addresses one and patches them as fixtures.
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m7w-${name}.png` });
}

interface Line {
  id: string;
  kind: string;
  name: string;
  universe: number;
}

test('discover, identify, re-address and patch simulated devices', async ({ page }) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const lines = await client
    .rdmLines()
    .then((result) => result as Line[])
    .catch(() => null);
  test.skip(lines === null, 'the server has no /rdm API yet');
  const line = lines?.find((candidate) => candidate.kind === 'simulated');
  test.skip(line === undefined, 'the server has no simulated RDM line (BEACON_SIM_RDM)');

  await client.rawCommand('show.unlock', {}).catch(() => undefined);
  const venue = (await client.rawCommand('venue.create', { name: 'RDM Hall' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'RDM Show',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /^RDM/ }).click();

  await page.getByRole('button', { name: 'Discover' }).click();
  const rows = page.locator('[data-testid^="rdm-row-"]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  expect(await rows.count()).toBeGreaterThan(0);
  await shot(page, 'rdm-devices');

  // Identify toggles on and off.
  const first = rows.first();
  const identify = first.getByRole('button', { name: 'Identify' });
  await identify.click();
  await expect(identify).toHaveAttribute('aria-pressed', 'true');
  await identify.click();
  await expect(identify).toHaveAttribute('aria-pressed', 'false');

  // Re-address the first device to a free address near the end of the universe.
  await first.getByRole('button', { name: 'Address…' }).click();
  const dialog = page.getByRole('dialog');
  const target = '400';
  await dialog.getByLabel('Start address').fill(target);
  await shot(page, 'rdm-address');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(first.locator('[data-testid^="address-"]')).toContainText(`${target}–`);

  // Patch everything that has a library match as fixtures.
  await page.getByRole('checkbox', { name: 'Select all devices' }).check();
  await page.getByRole('button', { name: 'Patch as new fixtures' }).click();
  const confirm = page.getByRole('dialog');
  await shot(page, 'rdm-patch');
  const create = confirm.getByRole('button', { name: /^Create \d+ fixtures?$/ });
  if (await create.isEnabled()) {
    await create.click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await client.request('GET', '/fixtures', { schema: z.array(z.unknown()) })).length,
      )
      .toBeGreaterThan(0);
  } else {
    await confirm.getByRole('button', { name: 'Cancel' }).click();
  }
});
