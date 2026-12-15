import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * Copy and paste of fixture settings (Ctrl+C / Ctrl+V): between cues, from a cue to Live, from
 * Live to a cue, and the Live tab's Copy button with Paste in the cue sheet. Live is never
 * cleared by a copy or a paste.
 *
 * Own server (FakeEngine) on E2E_PORT + 15.
 */

const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 15;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-fixtureclip-'));
  const server = createServer({ dataDir, host: '127.0.0.1', port: PORT, logLevel: 'warn' });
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

const WHITE = { kind: 'color', color: { r: 1, g: 1, b: 1, whiteBoost: false } };
const idList = z.array(z.object({ id: z.string() }));
const cuelistSchema = z.object({
  id: z.string(),
  cues: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      values: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  ),
});
const programmerSchema = z.object({
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});

test('Ctrl+C and Ctrl+V move fixture settings between cues and Live, with a toast each time', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Copy Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Copy', venueId: venue.id })) as {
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
    count: 2,
    name: 'Par {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -2, y: 4, z: 4 },
    spacing: { x: 4, y: 0, z: 0 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const first = fixtures[0]?.id ?? '';
  const second = fixtures[1]?.id ?? '';
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const full = Object.fromEntries(
    fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 1 }, Color: WHITE }]),
  );
  for (const [number, name] of [
    ['1', 'Intro'],
    ['2', 'Song'],
    ['3', 'Bridge'],
  ] as const) {
    await admin.rawCommand('cue.create', { cuelistId: list.id, number, name, values: full });
  }
  const cueOf = async (number: string) => {
    const current = await admin.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema });
    const cue = current.cues.find((c) => c.number === number);
    if (!cue) throw new Error(`no cue ${number}`);
    return cue;
  };
  const liveValues = async () =>
    (await admin.request('GET', '/programmer', { schema: programmerSchema })).values;
  /** A fixture's color, from its channel values (how edited colors are stored, SPEC §4.5). */
  const colorOf = (values: Record<string, Record<string, unknown>>, id: string) => {
    const level = (name: string) =>
      (values[id]?.[name] as { value?: number } | undefined)?.value ?? -1;
    return { r: level('ColorAdd_R'), g: level('ColorAdd_G'), b: level('ColorAdd_B') };
  };

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Fixture Controls/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  await cuelistTab(page, 'Worship Set').click();

  const row = (n: string) => page.locator(`[role="row"][data-number="${n}"]`);
  const swatch = (name: string) =>
    page.getByRole('group', { name: 'Color swatches' }).getByRole('button', { name, exact: true });
  const edits = page.getByTestId('edits-to');
  const isBlue = (c: { r: number; g: number; b: number } | undefined) =>
    (c?.b ?? 0) > 0.9 && (c?.r ?? 1) < 0.1 && (c?.g ?? 1) < 0.2;

  // Select both fixtures in the plan.
  const canvas = page.getByLabel('2D plan of the stage');
  await canvas.click({ position: { x: 5, y: 5 } });
  await canvas.press('Control+a');
  await expect(page.getByText('2 selected').first()).toBeVisible();

  // ---- cue to cue: make cue 1 red, copy, paste into cue 2 ---------------------------------
  await row('1').getByRole('gridcell').first().click();
  await expect(edits).toHaveText('→ Cue 1');
  await swatch('Red').click();
  // Both fixtures are red in cue 1 (and the page has heard so) before copying.
  for (const id of [first, second]) {
    await expect
      .poll(async () => colorOf((await cueOf('1')).values, id))
      .toMatchObject({ r: 1, g: 0, b: 0 });
  }
  // The copy reads the page's copy of the cue, which follows the server over the socket.
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+c');
  await expect(page.getByText(/Copied 2 fixtures \(\d+ values\) from Cue 1/)).toBeVisible();

  await row('2').getByRole('gridcell').first().click();
  await expect(edits).toHaveText('→ Cue 2');
  await page.keyboard.press('Control+v');
  await expect(page.getByText(/Pasted \d+ values into Cue 2/)).toBeVisible();
  await expect
    .poll(async () => colorOf((await cueOf('2')).values, second))
    .toMatchObject({ r: 1, g: 0, b: 0 });
  expect(colorOf((await cueOf('2')).values, first)).toMatchObject({ r: 1, g: 0, b: 0 });
  // Cue 3 is untouched, and Live was never involved.
  expect((await cueOf('3')).values[first]?.['Color']).toEqual(WHITE);
  expect(await liveValues()).toEqual({});

  // ---- cue to Live: the same copy goes into the Live tab ------------------------------------
  await cuelistTab(page, 'Live').click();
  await expect(edits).toHaveText('→ Live');
  await page.keyboard.press('Control+v');
  await expect(page.getByText(/Pasted \d+ values into Live/)).toBeVisible();
  await expect
    .poll(async () => colorOf(await liveValues(), second))
    .toMatchObject({ r: 1, g: 0, b: 0 });
  // Cue 2 still holds its values.
  expect(colorOf((await cueOf('2')).values, second)).toMatchObject({ r: 1, g: 0, b: 0 });

  // ---- Live to cue: make Live blue, copy it, paste into cue 3 --------------------------------
  await swatch('Blue').click();
  await expect.poll(async () => isBlue(colorOf(await liveValues(), first))).toBe(true);
  await expect.poll(async () => isBlue(colorOf(await liveValues(), second))).toBe(true);
  // As above: let the page hear the new Live values before copying them.
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+c');
  await expect(page.getByText(/Copied 2 fixtures \(\d+ values\) from Live/)).toBeVisible();
  await cuelistTab(page, 'Worship Set').click();
  await row('3').getByRole('gridcell').first().click();
  await expect(edits).toHaveText('→ Cue 3');
  await page.keyboard.press('Control+v');
  await expect(page.getByText(/Pasted \d+ values into Cue 3/)).toBeVisible();
  await expect.poll(async () => isBlue(colorOf((await cueOf('3')).values, first))).toBe(true);
  // The paste merged: the cue's own Dimmer stays, and Live still holds its blue.
  expect((await cueOf('3')).values[first]?.['Dimmer']).toEqual({ kind: 'raw', value: 1 });
  expect(isBlue(colorOf(await liveValues(), first))).toBe(true);

  // ---- the Live tab's Copy button, then Paste in the cue sheet merges into the cue -----------
  await cuelistTab(page, 'Live').click();
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByText(/Copied \d+ values from Live/)).toBeVisible();
  await cuelistTab(page, 'Worship Set').click();
  await row('1').getByRole('gridcell').first().click();
  await page.keyboard.press('Control+v');
  await expect(page.getByText(/Pasted \d+ values into 1 cue/)).toBeVisible();
  await expect.poll(async () => isBlue(colorOf((await cueOf('1')).values, second))).toBe(true);
  expect((await cueOf('1')).values[second]?.['Dimmer']).toEqual({ kind: 'raw', value: 1 });
  // Live was not cleared by any of it.
  expect(Object.keys(await liveValues()).length).toBe(2);
});
