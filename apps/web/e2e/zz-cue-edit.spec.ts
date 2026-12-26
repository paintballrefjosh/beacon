import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab } from './dock.js';

/**
 * Right-click a cue, Edit…: the dialog with every property of the cue (General, Timing, Contents,
 * Effects). Apply / OK write one undoable `cue.update`, Cancel discards, a taken number is
 * reported, the Contents tab stages values until OK, and Show Lock opens it read only. In a real
 * browser against the real server. Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 13;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-cueedit-'));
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

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    await page.screenshot({ path: `${SHOTS}/cueedit-${name}-${value}.png` });
  }
  await theme('dark');
}

const idList = z.array(z.object({ id: z.string() }));
const cueSchema = z.object({
  id: z.string(),
  number: z.string(),
  name: z.string(),
  notes: z.string().optional(),
  mode: z.string(),
  markEnabled: z.boolean(),
  timing: z.object({ fadeSec: z.number(), curve: z.string().optional() }),
  trigger: z.object({ kind: z.string(), waitSec: z.number().optional() }),
  link: z.object({ cueId: z.string(), loopCount: z.number().optional() }).optional(),
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const cuelistSchema = z.object({ cues: z.array(cueSchema) });

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

test('Cue Edit dialog: every property, Apply / OK / Cancel, undo, contents and read only', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Edit Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Edit', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'Dimmer',
    shortName: 'Dimmer',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: 'Standard',
        footprint: 1,
        channels: [{ offset: 0, attribute: 'Dimmer' }],
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 2,
    name: 'Dim {n}',
    universe: 1,
    startAddress: 1,
    position: { x: 0, y: 0, z: 4 },
    spacing: { x: 2, y: 0, z: 0 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  for (const [number, name] of [
    ['1', 'Intro'],
    ['2', 'Song'],
    ['3', 'Prayer'],
  ] as const) {
    await admin.rawCommand('cue.create', { cuelistId: list.id, number, name });
  }
  const cues = async () =>
    (await admin.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema })).cues;
  const cueNamed = async (name: string) => {
    const found = (await cues()).find((c) => c.name === name);
    if (!found) throw new Error(`no cue ${name}`);
    return found;
  };
  const intro = await cueNamed('Intro');
  await admin.rawCommand('cue.update', {
    cueId: intro.id,
    notes: 'Lights up slowly',
    values: Object.fromEntries(fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 1 } }])),
  });

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Cuelists/);
  await cuelistTab(page, 'Worship Set').click();

  const row = (n: string) => page.locator(`[role="row"][data-number="${n}"]`);
  const card = (n: string) => page.locator(`[role="option"][data-number="${n}"]`);
  const menu = page.getByRole('menu', { name: 'Cue actions' });
  const dialog = page.getByRole('dialog', { name: /^Edit cue/ });
  const edit = async (locator: Locator) => {
    await locator.click({ button: 'right' });
    await expect(menu.getByRole('menuitem').first()).toHaveText(/^Edit…/);
    await menu.getByRole('menuitem', { name: /^Edit…/ }).click();
    await expect(menu).toHaveCount(0);
    await expect(dialog).toBeVisible();
  };
  const tab = (name: string) => dialog.getByRole('tab', { name });
  await expect(row('3')).toBeVisible();

  // ---- Edit… opens the dialog on the cue under the pointer, with all five tabs ------------------
  await edit(row('2').locator('[data-col="name"]'));
  await expect(dialog).toContainText('Edit cue 2 · Song');
  await expect(dialog.getByRole('tab')).toHaveText([
    'General',
    'Timing',
    'Contents',
    'Effects',
    'Macros',
  ]);
  await expect(dialog.getByLabel('Cue', { exact: true })).toHaveValue('2');
  await expect(dialog.getByLabel('Name', { exact: true })).toHaveValue('Song');
  await expect(dialog.getByLabel('Mode', { exact: true })).toHaveValue('blocked');
  await expect(dialog.getByRole('checkbox', { name: /Mark/ })).toBeChecked();
  await expect(dialog.getByLabel('Notes', { exact: true })).toHaveValue('');
  await shots(page, 'general');

  // ---- Cancel throws the changes away ------------------------------------------------------------
  await dialog.getByLabel('Name', { exact: true }).fill('Discarded');
  await tab('Timing').click();
  await dialog.getByLabel('Fade time (seconds)').fill('9');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Song');
  expect((await cueNamed('Song')).timing.fadeSec).toBe(2);

  // ---- OK writes the name, notes, fade, curve, trigger, wait and link as one change -----------------
  await edit(row('2').locator('[data-col="name"]'));
  await dialog.getByLabel('Name', { exact: true }).fill('Song One');
  await dialog.getByLabel('Notes', { exact: true }).fill('Watch the drummer');
  await dialog.getByLabel('Mode', { exact: true }).selectOption('tracking');
  await tab('Timing').click();
  await dialog.getByLabel('Fade time (seconds)').fill('5');
  await dialog.getByLabel('Fade curve').selectOption('ease');
  await dialog.getByLabel('Trigger', { exact: true }).selectOption('follow');
  await dialog.getByLabel('Wait (seconds)').fill('1.5');
  await dialog.getByLabel('Link', { exact: true }).selectOption({ label: '3 Prayer' });
  await dialog.getByLabel('Loop count').fill('2');
  await shots(page, 'timing');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Song One');
  await expect(row('2').locator('[data-col="fade"]')).toContainText('5');
  await expect(row('2').locator('[data-col="wait"]')).toContainText('1.5');
  await expect(row('2').locator('[data-col="notes"]')).toHaveText('Watch the drummer');
  const saved = await cueNamed('Song One');
  expect(saved).toMatchObject({
    mode: 'tracking',
    notes: 'Watch the drummer',
    timing: { fadeSec: 5, curve: 'ease' },
    trigger: { kind: 'follow', waitSec: 1.5 },
  });
  expect(saved.link?.loopCount).toBe(2);
  expect(saved.link?.cueId).toBe((await cueNamed('Prayer')).id);

  // ---- One undo step takes all of it back -------------------------------------------------------
  await row('2').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+z');
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Song');
  const undone = await cueNamed('Song');
  expect(undone).toMatchObject({
    mode: 'blocked',
    timing: { fadeSec: 2 },
    trigger: { kind: 'go' },
  });
  expect(undone.link).toBeUndefined();
  await page.keyboard.press('Control+Shift+z');
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Song One');
  await page.keyboard.press('Control+z');
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Song');

  // ---- Apply keeps the dialog open; a taken number is reported and nothing is lost ---------------
  await edit(row('2').locator('[data-col="name"]'));
  await dialog.getByLabel('Name', { exact: true }).fill('Applied');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(row('2').locator('[data-col="name"]')).toHaveText('Applied');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Apply' })).toBeDisabled();
  await dialog.getByLabel('Cue', { exact: true }).fill('3');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Cue', { exact: true }).fill('2.5');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('2.5').locator('[data-col="name"]')).toHaveText('Applied');
  await expect(row('2')).toHaveCount(0);

  // ---- An invalid entry is explained and OK waits ------------------------------------------------
  await edit(row('2.5').locator('[data-col="name"]'));
  await dialog.getByLabel('Cue', { exact: true }).fill('abc');
  await expect(dialog).toContainText('A cue number is a positive number');
  await expect(dialog.getByRole('button', { name: 'OK' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // ---- Contents: the fixture values of the cue, staged like everything else -----------------------
  await edit(row('1').locator('[data-col="name"]'));
  await tab('Contents').click();
  await expect(dialog.getByRole('grid')).toBeVisible();
  await expect(dialog.locator('[data-fixture="1"]')).toBeVisible();
  await shots(page, 'contents');
  await dialog
    .getByRole('button', { name: /^Edit value/ })
    .first()
    .dblclick();
  await dialog.getByRole('textbox', { name: /^Edit / }).fill('50');
  await page.keyboard.press('Enter');
  await expect(dialog.locator('[data-fixture="1"]')).toContainText('50%');
  expect((await cueNamed('Intro')).values[fixtures[0]?.id ?? '']?.['Dimmer']).toMatchObject({
    value: 1,
  });
  await tab('Effects').click();
  await expect(dialog).toContainText('does not run or stop any effects');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(async () => (await cueNamed('Intro')).values[fixtures[0]?.id ?? '']?.['Dimmer'])
    .toMatchObject({ value: 0.5 });
  // One Undo takes it back.
  await row('1').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+z');
  await expect
    .poll(async () => (await cueNamed('Intro')).values[fixtures[0]?.id ?? '']?.['Dimmer'])
    .toMatchObject({ value: 1 });

  // ---- The horizontal layout opens the same dialog -----------------------------------------------
  await page.getByRole('button', { name: 'Horizontal' }).click();
  await expect(page.getByRole('listbox', { name: 'Cues, left to right' })).toBeVisible();
  await card('3').click({ button: 'right' });
  await menu.getByRole('menuitem', { name: /^Edit…/ }).click();
  await expect(dialog).toContainText('Edit cue 3 · Prayer');
  await dialog.getByLabel('Name', { exact: true }).fill('Prayer Two');
  await dialog.getByRole('button', { name: 'OK' }).click();
  await expect(card('3')).toContainText('Prayer Two');
  await page.getByRole('button', { name: 'Vertical' }).click();

  // ---- Show Lock: the dialog opens, but read only ------------------------------------------------
  await admin.rawCommand('show.lock', {});
  await expect(page.getByRole('button', { name: 'Show locked' })).toBeVisible();
  await edit(row('3').locator('[data-col="name"]'));
  await expect(dialog).toContainText('you cannot change it');
  await expect(dialog.getByLabel('Name', { exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'OK' })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Apply' })).toHaveCount(0);
  await shots(page, 'readonly');
  await dialog.getByRole('button', { name: 'Close' }).first().click();
  await expect(dialog).toHaveCount(0);
  await admin.rawCommand('show.unlock', {});

  // ---- The same from the cuelist tabs of the 2D page ---------------------------------------------
  await page.goto('/#/2d');
  await cuelistTab(page, 'Worship Set').click();
  await edit(
    page.getByTestId('page-2d').locator('[role="row"][data-number="3"] [data-col="name"]'),
  );
  await expect(dialog).toContainText('Edit cue 3');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
});
