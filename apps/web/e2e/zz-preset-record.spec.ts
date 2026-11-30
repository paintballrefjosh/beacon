import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * Preset recording takes the current values, exactly (SPEC §4.6): with a cue as the edit target
 * the cue's resolved values (set and tracked, running or not), with Live what is playing, with
 * intensity before the masters even at 0. The dialog names the source. Screenshots of the dialog
 * (dark and light) when E2E_SHOTS is set.
 *
 * Own server with the real engine on E2E_PORT + 40.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 40;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-precord-'));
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

/** The same screenshot in the dark and the light theme (switched on the page itself). */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  await theme('dark');
  await page.screenshot({ path: `${SHOTS}/precord-${name}-dark.png` });
  await theme('light');
  await page.screenshot({ path: `${SHOTS}/precord-${name}-light.png` });
  await theme('dark');
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

const dockTab = (page: Page, name: string) =>
  page.locator('.dv-tab').filter({ hasText: new RegExp(`^${name}`) });

/** Drag a panel's tab onto the right edge of another panel's group to split the workspace. */
async function splitRight(page: Page, tab: string, target: string) {
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error(`cannot split ${tab} from ${target}`);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 24, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
}

const idList = z.array(z.object({ id: z.string() }));
const presetList = z.array(
  z.object({
    name: z.string(),
    values: z.object({
      byFixture: z.record(
        z.string(),
        z.record(z.string(), z.object({ value: z.number() }).loose()),
      ),
    }),
  }),
);

const raw = (value: number) => ({ kind: 'raw', value });

test('Record preset: the selected cue, then Live under masters at zero', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Record Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Record', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'RGB Par',
    shortName: 'Par',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: '4ch',
        footprint: 4,
        channels: ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
          offset,
          attribute,
        })),
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 3,
    name: 'Par {n}',
    universe: 1,
    startAddress: 1,
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const [a, b, c] = fixtures.map((f) => f.id) as [string, string, string];

  const cuelist = async (name: string, cues: Record<string, unknown>[]) => {
    const list = (await admin.rawCommand('cuelist.create', { name })) as { id: string };
    for (const [i, values] of cues.entries()) {
      const cue = (await admin.rawCommand('cue.create', {
        cuelistId: list.id,
        number: String(i + 1),
        mode: i === 0 ? 'blocked' : 'tracking',
        values,
      })) as { id: string };
      await admin.rawCommand('cue.setTiming', { cueId: cue.id, timing: { fadeSec: 0 } });
    }
    return list.id;
  };
  // Cue 3 of the Worship Set holds one value itself and tracks the rest from cues 1 and 2.
  const worship = await cuelist('Worship Set', [
    { [a]: { Dimmer: raw(0.8), ColorAdd_R: raw(1) } },
    { [b]: { Dimmer: raw(0.3) } },
    { [a]: { ColorAdd_R: raw(0.2) } },
  ]);

  const presets = () => admin.request('GET', '/presets', { schema: presetList });
  const valuesOf = async (name: string) => {
    const found = (await presets()).find((p) => p.name === name);
    if (!found) throw new Error(`no preset ${name}`);
    return found.values.byFixture;
  };

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Presets/);
  await splitRight(page, 'Presets', 'Worship Set');

  const cuelistTab = (name: string) =>
    page.getByRole('tab', { name: new RegExp(name, 'i') }).first();
  await cuelistTab('Worship Set').click();
  await page.locator('[role="row"][data-number="3"]').getByRole('gridcell').first().click();

  const record = page.getByRole('toolbar', { name: 'Preset tools' }).getByRole('button', {
    name: 'Record',
    exact: true,
  });
  const dialog = () => page.getByRole('dialog').last();
  const categories = page.getByRole('tablist', { name: 'Preset categories' });

  // ---- From a cue that is not running ------------------------------------------------------
  await categories.getByRole('tab', { name: /^All/ }).click();
  await record.click();
  await expect(dialog()).toContainText('From Cue 3 in Worship Set');
  await dialog().getByRole('radio', { name: 'All fixtures' }).click();
  await dialog().getByLabel('Name', { exact: false }).fill('From cue three');
  await shots(page, '1-cue');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /From cue three/ })).toBeVisible();
  expect(await valuesOf('From cue three')).toEqual({
    [a]: { Dimmer: raw(0.8), ColorAdd_R: raw(0.2) },
    [b]: { Dimmer: raw(0.3) },
  });

  // ---- From Live: two cuelists at different masters, Grand Master 0 -------------------------
  const over = await cuelist('Over', [{ [a]: { Dimmer: raw(0.4) }, [c]: { Dimmer: raw(0.6) } }]);
  await admin.rawCommand('cuelist.go', { cuelistId: worship });
  await admin.rawCommand('cuelist.go', { cuelistId: over });
  await admin.rawCommand('cuelist.setMaster', { cuelistId: worship, level: 0.2 });
  await admin.rawCommand('cuelist.setMaster', { cuelistId: over, level: 0.7 });
  await admin.rawCommand('master.grand.set', { level: 0 });
  await cuelistTab('Live').click();
  await record.click();
  await expect(dialog()).toContainText('From Live');
  await dialog().getByRole('radio', { name: 'All fixtures' }).click();
  // Intensity only.
  for (const type of ['Color', 'Position', 'Beam', 'Other']) {
    await dialog().getByRole('checkbox', { name: type }).uncheck();
  }
  await dialog().getByLabel('Name', { exact: false }).fill('Live at zero');
  await shots(page, '2-live');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /Live at zero/ })).toBeVisible();
  expect(await valuesOf('Live at zero')).toEqual({
    [a]: { Dimmer: raw(0.8) },
    [b]: { Dimmer: raw(0) },
    [c]: { Dimmer: raw(0.6) },
  });

  // ---- Several cues selected: there is no single set of values ------------------------------
  await cuelistTab('Worship Set').click();
  await page.locator('[role="row"][data-number="1"]').getByRole('gridcell').first().click();
  await page
    .locator('[role="row"][data-number="2"]')
    .getByRole('gridcell')
    .first()
    .click({ modifiers: ['Shift'] });
  await record.click();
  await expect(dialog()).toContainText('2 cues are selected');
  await expect(dialog().getByRole('button', { name: 'Record preset' })).toBeDisabled();
  await shots(page, '3-many');
});
