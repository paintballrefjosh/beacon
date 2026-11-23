import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M8 exit criterion (SPEC §16), timecode in the browser: a cuelist follows the internal timecode
 * generator, two cues carry Timecode triggers (one set in the Cue Sheet's masked time dialog),
 * the generator is started in the Timecode panel and the cues fire by themselves: the active cue
 * changes from 1 to 2 to 3.
 *
 * The shared e2e server runs the FakeEngine, which has no playback state to follow, so this spec
 * boots its own server on the real engine in a temp data directory, on the port after the
 * Planning Center spec's.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 3;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-tc-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new RealEngine(),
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

const playbackSchema = z.object({
  cuelists: z.array(z.object({ activeCueNumber: z.string().nullable() })),
});

test('M8 exit: timecode cues fire from the internal generator', async ({ page }) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Timed show',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const list = (await client.rawCommand('cuelist.create', { name: 'Timed' })) as { id: string };
  await client.rawCommand('cue.create', { cuelistId: list.id, name: 'Walk in' });
  await client.rawCommand('cue.create', { cuelistId: list.id, name: 'Song one' });
  await client.rawCommand('cue.create', {
    cuelistId: list.id,
    name: 'Song two',
    trigger: { kind: 'timecode', frame: '00:00:05:00' },
  });

  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  // ---- The cuelist follows the internal generator -------------------------------------------
  await addPanel(page, /^Cuelists/);
  await page.getByRole('button', { name: 'Options for cuelist Timed' }).click();
  await page.getByRole('menuitem', { name: 'Timecode…' }).click();
  const settings = page.getByRole('dialog', { name: 'Timecode of Timed' });
  await expect(settings.getByRole('checkbox', { name: 'Follow timecode' })).toBeChecked();
  await expect(settings.getByLabel('Source')).toHaveValue('internal');
  await settings.getByLabel('Frame rate of the cue times').selectOption('30');
  await shot(page, 'timecode-cuelist-settings');
  await settings.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByTestId('timecode-badge')).toBeVisible();

  // ---- A masked timecode trigger in the Cue Sheet -------------------------------------------
  await expect(page.getByRole('columnheader', { name: 'Timecode' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Trigger of cue 2' }).selectOption('timecode');
  const trigger = page.getByRole('dialog', { name: 'Timecode trigger of cue 2' });
  const time = trigger.getByLabel('Time (HH:MM:SS:FF)');
  await time.pressSequentially('00000200');
  await expect(time).toHaveValue('00:00:02:00');
  await shot(page, 'timecode-trigger-dialog');
  await trigger.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: /Timecode of cue 2: 00:00:02:00/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /Timecode of cue 3: 00:00:05:00/ })).toBeVisible();
  await shot(page, 'timecode-cue-sheet');

  // ---- Start the generator: the cues fire ---------------------------------------------------
  await addPanel(page, /^Timecode/);
  const transport = page.getByRole('group', { name: 'Internal generator controls' });
  await expect(transport).toBeVisible();
  await shot(page, 'timecode-panel-stopped');
  await transport.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByTestId('timecode-readout').first()).toContainText('Running');
  await expect
    .poll(
      async () =>
        (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
          ?.activeCueNumber,
      { timeout: 15_000 },
    )
    .toBe('2');
  await shot(page, 'timecode-panel-running');
  await expect
    .poll(
      async () =>
        (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
          ?.activeCueNumber,
      { timeout: 15_000 },
    )
    .toBe('3');

  // ---- The readout in the Playback panel follows; stop and locate ---------------------------
  await addPanel(page, /^Playback/);
  const value = page.getByTestId('timecode-value').first();
  await expect(value).toHaveText(/^00:00:0[5-9]:\d\d$/);
  await shot(page, 'timecode-playback-readout');
  await page.getByRole('tab', { name: 'Timecode' }).click();
  await transport.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByTestId('timecode-readout').first()).toContainText('Stopped');
  await transport.getByRole('button', { name: 'Reset to zero' }).click();
  await expect(page.getByTestId('timecode-value').first()).toHaveText('00:00:00:00');
});
