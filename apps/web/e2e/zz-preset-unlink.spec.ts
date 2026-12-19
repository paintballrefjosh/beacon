import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * Unlinking from presets and editing a cue's effects (SPEC §4.6, §6), in a cue that is not live:
 * changing a color a preset gives shows a short note and drops the preset's name in Fixture
 * Controls; the Effects panel changes a tracked effect from the selected cue on.
 *
 * Own server with the real engine.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 37;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-unlink-'));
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
  await page.screenshot({ path: `${SHOTS}/unlink-${name}-dark.png` });
  await theme('light');
  await page.screenshot({ path: `${SHOTS}/unlink-${name}-light.png` });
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

/** Drag a panel's tab onto the edge of another panel's group to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error(`cannot split ${tab} from ${target}`);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

test('A changed color leaves its preset, and a cue effect changes while not live', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Edit Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Edit', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  // An RGB par: Dimmer at +0, red +1, green +2, blue +3.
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
    count: 2,
    name: 'Par {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -2, y: 4, z: 4 },
    spacing: { x: 4, y: 0, z: 0 },
  });
  const ids = (
    await admin.request('GET', '/fixtures', { schema: z.array(z.object({ id: z.string() })) })
  ).map((f) => f.id);
  const warm = {
    ColorAdd_R: { kind: 'raw', value: 1 },
    ColorAdd_G: { kind: 'raw', value: 0.6 },
    ColorAdd_B: { kind: 'raw', value: 0.2 },
  };
  const { preset } = (await admin.rawCommand('preset.record', {
    category: 'Color',
    number: 1,
    name: 'Warm White',
    values: { byFixture: Object.fromEntries(ids.map((id) => [id, warm])) },
  })) as { preset: { id: string } };
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const link = { Preset_Color: { kind: 'preset', presetId: preset.id } };
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Intro',
    mode: 'tracking',
    values: Object.fromEntries(ids.map((id) => [id, link])),
    effects: [
      {
        id: crypto.randomUUID(),
        name: 'Pulse',
        targets: { fixtureIds: ids },
        kind: 'waveform',
        attributes: ['Dimmer'],
        waveform: 'sine',
        rate: { mode: 'hz', hz: 1 },
        size: 0.5,
      },
    ],
  });
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '2',
    name: 'Song',
    mode: 'tracking',
  });
  const cues = async () =>
    (
      await admin.request('GET', `/cuelists/${list.id}`, {
        schema: z.object({
          cues: z.array(
            z.object({
              values: z.record(z.string(), z.record(z.string(), z.unknown())),
              effects: z.array(
                z.object({
                  size: z.number(),
                  targets: z.object({ fixtureIds: z.array(z.string()) }),
                }),
              ),
            }),
          ),
        }),
      })
    ).cues;

  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Fixture Controls/);
  await addPanel(page, /^Effects/);
  await split(page, 'Fixture Controls', 'Worship Set', 'right');
  await split(page, 'Effects', 'Worship Set', 'bottom');
  await cuelistTab(page, 'Worship Set').click();
  await page.locator('[role="row"][data-number="2"]').getByRole('gridcell').first().click();
  await admin.rawCommand('selection.set', { fixtureIds: [ids[0]] });

  // ---- color: linked, then unlinked by a change ----------------------------------------------
  const color = page.locator('[data-section="color"]');
  await expect(color.getByTestId('preset-link')).toHaveText('Warm White');
  await shots(page, 'linked');
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Red', exact: true })
    .click();
  await expect(page.getByText('Color unlinked from Warm White on 1 light.')).toBeVisible();
  await expect(color.getByTestId('preset-link')).toHaveCount(0);
  await shots(page, 'unlinked');
  expect((await cues())[0]?.values[ids[0] ?? '']).toEqual(link);

  // ---- effect: tracked from cue 1, changed in cue 2 ------------------------------------------
  // Opening the row selects both lights; a change takes effect at once, for both.
  await page
    .getByTestId('fx-list')
    .getByRole('button', { name: /^Edit / })
    .click();
  const size = page.getByRole('spinbutton', { name: /^Size/ });
  await size.fill('90');
  await shots(page, 'effect');
  await expect.poll(async () => (await cues())[1]?.effects.map((fx) => fx.size)).toEqual([0.9]);
  expect((await cues())[0]?.effects.map((fx) => fx.size)).toEqual([0.5]);
  // For a moment after its own selection change the page ignores one from elsewhere.
  await page.waitForTimeout(1500);
  await admin.rawCommand('selection.set', { fixtureIds: [ids[0]] });
  await expect(page.getByTestId('fx-applies')).toContainText('to the selected light only');
  await size.fill('10');
  await expect
    .poll(async () =>
      (await cues())[1]?.effects.map((fx) => [fx.size, fx.targets.fixtureIds.length]),
    )
    .toEqual([
      [0.9, 1],
      [0.1, 1],
    ]);
});
