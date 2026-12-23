import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * Presets: recording from Live (selected or all fixtures, with the value types
 * ticked), the grand master not scaling what is recorded, the right-click menu on a preset
 * (Apply, Edit, Update, Duplicate, Delete) and the custom categories (add, record into, delete and
 * move). Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server with the real engine on E2E_PORT + 13.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 13;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-presets-'));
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
  await page.screenshot({ path: `${SHOTS}/presets-${name}-dark.png` });
  await theme('light');
  await page.screenshot({ path: `${SHOTS}/presets-${name}-light.png` });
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

/** The DMX values of universe 1 as the server outputs them right now (via the output topic). */
async function readUniverse(page: Page): Promise<number[]> {
  const base64 = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(`ws://${location.host}/api/v1/ws`);
        const timer = setTimeout(() => reject(new Error('no output frame')), 5000);
        socket.onopen = () =>
          socket.send(JSON.stringify({ type: 'subscribe', topics: ['output:1'] }));
        socket.onmessage = (message: MessageEvent<string>) => {
          const parsed = JSON.parse(message.data) as {
            type: string;
            topic?: string;
            data?: { data: string };
          };
          if (parsed.type === 'event' && parsed.topic === 'output:1' && parsed.data) {
            clearTimeout(timer);
            socket.close();
            resolve(parsed.data.data);
          }
        };
      }),
  );
  return [...Buffer.from(base64, 'base64')];
}

const WHITE = { kind: 'color', color: { r: 1, g: 1, b: 1, whiteBoost: false } };
const idList = z.array(z.object({ id: z.string() }));
const presetList = z.array(
  z.object({
    id: z.string(),
    number: z.number(),
    name: z.string(),
    category: z.string(),
    scope: z.string(),
    values: z.object({
      byFixture: z.record(
        z.string(),
        z.record(z.string(), z.object({ value: z.number() }).loose()),
      ),
    }),
  }),
);
const categoryList = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    order: z.number(),
    families: z.array(z.string()),
  }),
);

test('Presets: record from Live, the right-click menu and custom categories', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Preset Hall' })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', { name: 'Presets', venueId: venue.id })) as {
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
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const [a, b] = [fixtures[0]?.id ?? '', fixtures[1]?.id ?? ''];
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const cue = (await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Intro',
    values: Object.fromEntries(
      fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 0.8 }, Color: WHITE }]),
    ),
  })) as { id: string };
  await admin.rawCommand('cue.setTiming', { cueId: cue.id, timing: { fadeSec: 0 } });

  const presets = () => admin.request('GET', '/presets', { schema: presetList });
  const byName = async (name: string) => {
    const found = (await presets()).find((p) => p.name === name);
    if (!found) throw new Error(`no preset ${name}`);
    return found;
  };

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Presets/);

  // Select both fixtures on the plan, then work in the Presets panel (the selection is shared).
  await page
    .locator('.dv-tab')
    .filter({ hasText: /^2D Plan/ })
    .first()
    .click();
  const canvas = page.getByLabel('2D plan of the stage');
  await canvas.click({ position: { x: 5, y: 5 } });
  await canvas.press('Control+a');
  await expect(page.getByText('2 selected').first()).toBeVisible();
  await page
    .locator('.dv-tab')
    .filter({ hasText: /^Presets/ })
    .first()
    .click();

  const tabs = page.getByRole('tablist', { name: 'Preset categories' });
  const record = page.getByRole('toolbar', { name: 'Preset tools' }).getByRole('button', {
    name: 'Record',
    exact: true,
  });
  const dialog = () => page.getByRole('dialog').last();

  // ---- Live values: record the selected fixtures, intensity only --------------------------
  await admin.rawCommand('programmer.setIntensity', { fixtureIds: [a], level: 1 });
  await admin.rawCommand('programmer.setColor', {
    fixtureIds: [a],
    color: { r: 1, g: 0, b: 0, whiteBoost: false },
  });
  await tabs.getByRole('tab', { name: /^Intensity/ }).click();
  await shots(page, '1-empty');
  await record.click();
  await expect(dialog().getByRole('radio', { name: /Selected fixtures \(2\)/ })).toBeChecked();
  // The Intensity category ticks only Intensity.
  await expect(dialog().getByRole('checkbox', { name: 'Intensity' })).toBeChecked();
  await expect(dialog().getByRole('checkbox', { name: 'Color' })).not.toBeChecked();
  await dialog().getByLabel('Name', { exact: false }).fill('Live full');
  await shots(page, '2-record-dialog');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /Live full/ })).toBeVisible();
  const liveFull = await byName('Live full');
  expect(liveFull.category).toBe('Intensity');
  // Only intensity, for both fixtures: the one at zero is a real value, the color is left out.
  expect(liveFull.values.byFixture[a]).toEqual({ Dimmer: { kind: 'raw', value: 1 } });
  expect(liveFull.values.byFixture[b]).toEqual({ Dimmer: { kind: 'raw', value: 0 } });
  await shots(page, '3-recorded');

  // ---- The grand master does not scale a recorded level -----------------------------------
  await admin.rawCommand('master.grand.set', { level: 0.5 });
  await expect.poll(async () => (await readUniverse(page))[0], { timeout: 8000 }).toBeLessThan(140);
  await record.click();
  await dialog().getByRole('radio', { name: 'All fixtures' }).click();
  await dialog().getByLabel('Name', { exact: false }).fill('At half master');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /At half master/ })).toBeVisible();
  expect((await byName('At half master')).values.byFixture[a]?.['Dimmer']?.value).toBe(1);
  await admin.rawCommand('master.grand.set', { level: 1 });

  // ---- A cue playing with nothing in Live: its output is recorded -------------------------
  await admin.rawCommand('programmer.clear', {});
  await admin.rawCommand('cuelist.jump', { cuelistId: list.id, cueNumber: '1' });
  await expect
    .poll(async () => (await readUniverse(page)).slice(0, 8), { timeout: 8000 })
    .toEqual([204, 255, 255, 255, 204, 255, 255, 255]);
  await tabs.getByRole('tab', { name: /^All/ }).click();
  await record.click();
  await dialog().getByRole('radio', { name: 'All fixtures' }).click();
  // The All category ticks every type; keep intensity and color.
  for (const type of ['Position', 'Beam', 'Other']) {
    await dialog().getByRole('checkbox', { name: type }).uncheck();
  }
  await dialog().getByLabel('Name', { exact: false }).fill('Cue look');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /Cue look/ })).toBeVisible();
  const cueLook = await byName('Cue look');
  for (const id of [a, b]) {
    expect(cueLook.values.byFixture[id]?.['Dimmer']?.value).toBeCloseTo(0.8, 2);
    expect(cueLook.values.byFixture[id]?.['ColorAdd_R']?.value).toBeCloseTo(1, 2);
  }
  await admin.rawCommand('cuelist.release', { cuelistId: list.id });

  // ---- The right-click menu ---------------------------------------------------------------
  await tabs.getByRole('tab', { name: /^Intensity/ }).click();
  const tile = page.getByRole('button', { name: /Live full/ });
  await tile.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Preset Live full' });
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Apply',
    'Edit…F2',
    'Update from current values…',
    'Duplicate',
    'Approve',
    'Delete…',
  ]);
  await shots(page, '4-preset-menu');

  // Duplicate.
  await menu.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(page.getByRole('button', { name: /Live full copy/ })).toBeVisible();
  const copy = await byName('Live full copy');
  expect(copy.values).toEqual(liveFull.values);
  expect(copy.number).not.toBe(liveFull.number);

  // Edit (rename) from the keyboard (Shift+F10 opens the same menu).
  await page.getByRole('button', { name: /Live full copy/ }).focus();
  await page.keyboard.press('Shift+F10');
  await page.getByRole('menuitem', { name: /^Edit/ }).click();
  await dialog().getByLabel('Name', { exact: true }).fill('Renamed');
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('button', { name: /Renamed/ })).toBeVisible();

  // Update from current values (Live): Live now holds fixture 2 at 40%, selection is both fixtures.
  await admin.rawCommand('programmer.setIntensity', { fixtureIds: [a, b], level: 0.4 });
  await page
    .getByRole('button', { name: /Live full/ })
    .first()
    .click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Update from current values…' }).click();
  await expect(dialog().getByRole('heading', { name: 'Update preset Live full' })).toBeVisible();
  await shots(page, '5-update-dialog');
  await dialog().getByRole('button', { name: 'Update' }).click();
  await expect
    .poll(async () => (await byName('Live full')).values.byFixture[a]?.['Dimmer']?.value)
    .toBeCloseTo(0.4, 2);
  expect((await byName('Live full')).number).toBe(liveFull.number);

  // Delete asks first.
  await page.getByRole('button', { name: /Renamed/ }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await expect(dialog()).toBeVisible();
  expect((await presets()).some((p) => p.name === 'Renamed')).toBe(true);
  await dialog().getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByRole('button', { name: /Renamed/ })).toHaveCount(0);
  await admin.rawCommand('programmer.clear', {});

  // ---- Custom categories ------------------------------------------------------------------
  await page.getByRole('button', { name: 'Add category' }).click();
  await dialog().getByLabel('Name', { exact: true }).fill('Worship looks');
  await dialog().getByRole('checkbox', { name: 'Color' }).check();
  await shots(page, '6-category-dialog');
  await dialog().getByRole('button', { name: 'Create category' }).click();
  const worship = tabs.getByRole('tab', { name: /^Worship looks/ });
  await expect(worship).toHaveAttribute('aria-selected', 'true');
  const made = (await admin.request('GET', '/preset-categories', { schema: categoryList })).find(
    (c) => c.name === 'Worship looks',
  );
  expect(made?.families).toEqual(['Intensity', 'Color']);
  expect(
    (await admin.request('GET', '/preset-categories', { schema: categoryList })).map((c) => c.name),
  ).toEqual(['Intensity', 'Position', 'Color', 'Beam', 'All', 'Effects', 'Worship looks']);

  // Record into it: the filter ticks Intensity and Color.
  await record.click();
  await expect(dialog().getByRole('checkbox', { name: 'Intensity' })).toBeChecked();
  await expect(dialog().getByRole('checkbox', { name: 'Color' })).toBeChecked();
  await expect(dialog().getByRole('checkbox', { name: 'Position' })).not.toBeChecked();
  await dialog().getByRole('radio', { name: 'All fixtures' }).click();
  await dialog().getByLabel('Name', { exact: false }).fill('Opening');
  await dialog().getByRole('button', { name: 'Record preset' }).click();
  await expect(page.getByRole('button', { name: /Opening/ })).toBeVisible();
  expect((await byName('Opening')).category).toBe(made?.id);
  await shots(page, '7-custom-category');

  // The tab menu: edit, and delete with the presets moved to another category.
  await worship.click({ button: 'right' });
  await expect(
    page.getByRole('menu', { name: 'Category Worship looks' }).getByRole('menuitem'),
  ).toHaveText(['Edit category…', 'Move left', 'Move right', 'Delete category…']);
  await shots(page, '8-category-menu');
  await page.getByRole('menuitem', { name: 'Move left' }).click();
  await expect
    .poll(async () =>
      (await admin.request('GET', '/preset-categories', { schema: categoryList })).map(
        (c) => c.name,
      ),
    )
    .toEqual(['Intensity', 'Position', 'Color', 'Beam', 'All', 'Worship looks', 'Effects']);
  await worship.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Delete category…' }).click();
  await expect(dialog()).toContainText('The category holds 1 preset.');
  await dialog().getByLabel('Move its presets to').selectOption('All');
  await shots(page, '9-delete-category');
  await dialog().getByRole('button', { name: 'Move presets and delete' }).click();
  await expect(worship).toHaveCount(0);
  const opening = await byName('Opening');
  expect(opening.category).toBe('All');
  // The preset kept its values.
  expect(opening.values.byFixture[a]?.['Dimmer']).toBeDefined();
  await tabs.getByRole('tab', { name: /^All/ }).click();
  await expect(page.getByRole('button', { name: /Opening/ })).toBeVisible();
  await shots(page, '10-after-delete');
});
