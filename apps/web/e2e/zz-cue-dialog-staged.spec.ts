import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab } from './dock.js';

/**
 * The cue Edit dialog stages every tab: editing values and effects of the LIVE cue changes
 * neither the cue nor the DMX output until Apply / OK, which is one command and one undo step;
 * Cancel and Esc discard (Esc asks first); a change made elsewhere meanwhile is not written over.
 * Own server with the real engine on E2E_PORT + 35. Screenshots (`staged-*`, dark and light) when
 * E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 35;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-cuestaged-'));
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
    await page.screenshot({ path: `${SHOTS}/staged-${name}-${value}.png` });
  }
  await theme('dark');
}

const idList = z.array(z.object({ id: z.string() }));
const cueSchema = z.object({
  id: z.string(),
  name: z.string(),
  values: z.record(z.string(), z.record(z.string(), z.looseObject({}))),
  effects: z.array(z.looseObject({ id: z.string() })),
});
const cuelistSchema = z.object({ cues: z.array(cueSchema) });
const outputSchema = z.object({ values: z.array(z.number()) });
const auditSchema = z.array(z.looseObject({}));

test('Cue Edit dialog: Contents and Effects are staged until Apply', async ({ page }) => {
  test.setTimeout(240_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Staged Hall' })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', { name: 'Staged', venueId: venue.id })) as {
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
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const [one, two] = fixtures.map((f) => f.id) as [string, string];
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const dim = (value: number) => ({ Dimmer: { kind: 'raw', value } });
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Intro',
    timing: { fadeSec: 0 },
    values: { [one]: dim(1), [two]: dim(0.2) },
    // An effect that changes nothing you can measure (size 0), to have one to remove.
    effects: [
      {
        id: crypto.randomUUID(),
        name: 'Pulse',
        targets: { fixtureIds: [two] },
        kind: 'waveform',
        attributes: ['Dimmer'],
        waveform: 'sine',
        rate: { mode: 'hz', hz: 1 },
        size: 0,
      },
    ],
  });

  const cue = async () =>
    (await admin.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema })).cues[0];
  const dimmer = async (fixture: string) =>
    ((await cue())?.values[fixture]?.['Dimmer'] as { value?: number } | undefined)?.value;
  const output = async () =>
    (await admin.request('GET', '/outputs/1/values', { schema: outputSchema })).values.slice(0, 2);
  const updates = async () =>
    (await admin.request('GET', '/audit?command=cue.update&limit=50', { schema: auditSchema }))
      .length;

  await admin.rawCommand('cuelist.go', { cuelistId: list.id });
  await expect.poll(async () => (await output())[0]).toBe(255);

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

  const row = page.locator('[role="row"][data-number="1"]');
  const dialog = page.getByRole('dialog', { name: /^Edit cue/ });
  const ask = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  const tab = (name: RegExp) => dialog.getByRole('tab', { name });
  const open = async () => {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Edit…/ }).click();
    await expect(dialog).toBeVisible();
  };
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  const edit = async (fixture: string, value: string) => {
    await dialog.getByRole('button', { name: `Edit value of ${fixture} Dimmer` }).dblclick();
    const input = dialog.getByRole('textbox', { name: `Edit ${fixture} Dimmer` });
    await input.fill(value);
    return input;
  };

  // ---- Cancel: nothing was ever sent ------------------------------------------------------------
  await open();
  await tab(/^Contents/).click();
  await (await edit('1 Dim 1', '50')).press('Enter');
  await expect(dialog.getByText('Unsaved changes')).toBeVisible();
  await expect(dialog.locator('[data-fixture="1"]')).toContainText('50%');
  await shots(page, 'contents');
  await tab(/^Effects/).click();
  await dialog.getByRole('button', { name: /^Remove effect/ }).click();
  await expect(dialog).toContainText('does not run or stop any effects');
  await shots(page, 'effects');
  await expect.poll(output).toEqual([255, 51]);
  await button('Cancel').click();
  await expect(dialog).toHaveCount(0);
  expect(await dimmer(one)).toBe(1);
  expect((await cue())?.effects).toHaveLength(1);
  expect(await updates()).toBe(0);

  // ---- Esc: ends a cell edit; with changes it asks before discarding ----------------------------
  await open();
  await tab(/^Contents/).click();
  await (await edit('1 Dim 1', '50')).press('Enter');
  await (await edit('2 Dim 2', '90')).press('Escape');
  await expect(dialog.getByRole('textbox', { name: /^Edit / })).toHaveCount(0);
  await expect(ask).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(ask).toBeVisible();
  await shots(page, 'discard');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog.locator('[data-fixture="1"]')).toContainText('50%');
  await page.keyboard.press('Escape');
  await ask.getByRole('button', { name: 'Discard changes' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await updates()).toBe(0);

  // ---- Typing a value and clicking Apply at once saves that value -------------------------------
  await open();
  await tab(/^Contents/).click();
  await (await edit('1 Dim 1', '80')).press('Enter');
  await edit('2 Dim 2', '40');
  await button('Apply').click();
  await expect.poll(() => dimmer(two)).toBe(0.4);
  expect(await dimmer(one)).toBe(0.8);
  expect(await updates()).toBe(1);
  await expect(button('Apply')).toBeDisabled();

  // ---- Somebody else changes the cue while the dialog is open -----------------------------------
  await (await edit('1 Dim 1', '60')).press('Enter');
  await admin.rawCommand('cue.update', {
    cueId: (await cue())?.id,
    name: 'Walk in',
    valuesPatch: { set: { [two]: dim(0.1) } },
  });
  await expect(dialog).toContainText('Walk in');
  await expect(dialog.locator('[data-fixture="2"]')).toContainText('10%');
  await expect(dialog.getByTestId('cue-edit-conflict')).toHaveCount(0);
  await admin.rawCommand('cue.update', {
    cueId: (await cue())?.id,
    valuesPatch: { set: { [one]: dim(0.3) } },
  });
  await expect(dialog.getByTestId('cue-edit-conflict')).toBeVisible();
  await expect(dialog.locator('[data-fixture="1"]')).toContainText('60%');
  await shots(page, 'conflict');

  // ---- Every tab in one command, and one undo takes all of it back ------------------------------
  const before = await updates();
  await tab(/^Effects/).click();
  await dialog.getByRole('button', { name: /^Remove effect/ }).click();
  await tab(/^General/).click();
  await dialog.getByLabel('Name', { exact: true }).fill('Opening');
  await button('OK').click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await cue())?.name).toBe('Opening');
  expect(await dimmer(one)).toBe(0.6);
  expect(await dimmer(two)).toBe(0.1);
  expect((await cue())?.effects).toHaveLength(0);
  expect(await updates()).toBe(before + 1);
  await row.locator('[data-col="fx"]').click();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await cue())?.name).toBe('Walk in');
  expect(await dimmer(one)).toBe(0.3);
  expect((await cue())?.effects).toHaveLength(1);
});
