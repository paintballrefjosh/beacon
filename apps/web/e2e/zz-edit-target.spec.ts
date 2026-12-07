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
 * Editing a cue from Fixture Controls (the edit target): select a cue that is not live, change its
 * color there, see the change in the plan preview while the DMX output stays put, GO to the
 * cue to see the color on the output, undo it, and then edit Live from the Live tab.
 * Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server with the real engine on E2E_PORT + 11.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 11;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-edittarget-'));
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
  await page.screenshot({ path: `${SHOTS}/edittarget-${name}-dark.png` });
  await theme('light');
  await page.screenshot({ path: `${SHOTS}/edittarget-${name}-light.png` });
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

test('Edit target: a selected cue takes the edits, Live takes the Live values', async ({
  page,
}) => {
  test.setTimeout(180_000);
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
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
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
    const cue = (await admin.rawCommand('cue.create', {
      cuelistId: list.id,
      number,
      name,
      values: full,
    })) as { id: string };
    await admin.rawCommand('cue.setTiming', { cueId: cue.id, timing: { fadeSec: 0 } });
  }
  const cueOf = async (number: string) => {
    const current = await admin.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema });
    const cue = current.cues.find((c) => c.number === number);
    if (!cue) throw new Error(`no cue ${number}`);
    return cue;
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
  await addPanel(page, /^(Fixture )?Inspector/);
  // Plan on the left over the whole height, Cuelists top right, Fixture Controls bottom right.
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  await cuelistTab(page, 'Worship Set').click();

  // The quiet line in Fixture Controls says where edits go (there is no banner in the plan or there).
  const banner = page.getByTestId('edits-to');
  const bannerText = banner;
  const row = (n: string) => page.locator(`[role="row"][data-number="${n}"]`);
  const look = (id: string) => page.locator(`li[data-fixture-id="${id}"]`);
  const plan = page.getByLabel('2D plan of the stage');

  // Select both fixtures in the plan (Ctrl+A on the canvas).
  const canvas = page.getByLabel('2D plan of the stage');
  await canvas.click({ position: { x: 5, y: 5 } });
  await canvas.press('Control+a');
  await expect(page.getByText('2 selected').first()).toBeVisible();

  // The cuelist tab comes up on its first cue, so that is where edits go (SPEC 5.4) ...
  await expect(bannerText).toHaveText('→ Cue 1');
  await expect(plan.first()).toHaveAttribute('data-mode', 'preview');
  // ... and on the Live tab it is the programmer, and the plan stays on Live.
  await cuelistTab(page, 'Live').click();
  await expect(bannerText).toHaveText('→ Live');
  await expect(plan.first()).toHaveAttribute('data-mode', 'live');
  expect((await readUniverse(page)).slice(0, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  await shots(page, '1-live');

  await cuelistTab(page, 'Worship Set').click();
  // Select cue 3 (not live): the plan previews it and the banner says so.
  await row('3').getByRole('gridcell').first().click();
  await expect(bannerText).toHaveText('→ Cue 3');
  await expect(banner).toHaveAttribute('data-kind', 'cue');
  await expect(plan.first()).toHaveAttribute('data-mode', 'preview');
  await expect(page.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'cue');
  await expect(look(fixtures[0]?.id ?? '')).toHaveAttribute('data-lit', 'true');
  await expect(look(fixtures[0]?.id ?? '')).toHaveAttribute('data-color', '#ffffff');

  // Change the color in Fixture Controls: the preview shows it ...
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Red', exact: true })
    .click();
  await expect(look(fixtures[0]?.id ?? '')).toHaveAttribute('data-color', '#ff0000');
  await expect(look(fixtures[1]?.id ?? '')).toHaveAttribute('data-color', '#ff0000');
  await shots(page, '2-cue-not-live');
  // ... the cue stores it ...
  const stored = (await cueOf('3')).values[fixtures[0]?.id ?? ''];
  // As the fixture's channel values (SPEC §4.5).
  expect(stored).toMatchObject({
    Dimmer: { kind: 'raw', value: 1 },
    ColorAdd_R: { kind: 'raw', value: 1 },
    ColorAdd_G: { kind: 'raw', value: 0 },
    ColorAdd_B: { kind: 'raw', value: 0 },
  });
  expect(stored).not.toHaveProperty('Color');
  // ... and the output does not move.
  await page.waitForTimeout(400);
  expect((await readUniverse(page)).slice(0, 8)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  // Live is untouched.
  expect((await admin.request('GET', '/programmer', { schema: programmerSchema })).values).toEqual(
    {},
  );
  // Other cues are untouched.
  expect((await cueOf('2')).values[fixtures[0]?.id ?? '']).toEqual({
    Dimmer: { kind: 'raw', value: 1 },
    Color: WHITE,
  });

  // GO to cue 3: the color is on the output.
  await admin.rawCommand('cuelist.jump', { cuelistId: list.id, cueNumber: '3' });
  await expect
    .poll(async () => (await readUniverse(page)).slice(0, 8), { timeout: 8000 })
    .toEqual([255, 255, 0, 0, 255, 255, 0, 0]);
  // The cue is running now: the banner says LIVE, and an edit shows on the output at once.
  await expect(bannerText).toHaveText('→ Cue 3');
  await expect(banner).toHaveAttribute('data-cue-live', 'true');
  await shots(page, '3-cue-live');
  // Edits of the same values within a second are one undo step, so let the red one settle.
  await page.waitForTimeout(1200);
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Green', exact: true })
    .click();
  await expect
    .poll(
      async () => {
        const [dimmer, r, g, b] = (await readUniverse(page)).slice(0, 4) as [
          number,
          number,
          number,
          number,
        ];
        return dimmer === 255 && r < 20 && g > 100 && b < 50;
      },
      { timeout: 8000 },
    )
    .toBe(true);

  // Undo (Ctrl+Z in the cuelist): the green is gone from the cue and from the output.
  await row('3').getByRole('gridcell').first().click();
  await page.keyboard.press('Control+z');
  await expect
    .poll(async () => (await readUniverse(page)).slice(0, 4), { timeout: 8000 })
    .toEqual([255, 255, 0, 0]);
  await page.keyboard.press('Control+z');
  await expect
    .poll(async () => (await readUniverse(page)).slice(0, 4), { timeout: 8000 })
    .toEqual([255, 255, 255, 255]);
  expect((await cueOf('3')).values[fixtures[0]?.id ?? '']).toEqual({
    Dimmer: { kind: 'raw', value: 1 },
    Color: WHITE,
  });

  // Two cues selected: nothing to edit.
  await row('1')
    .getByRole('gridcell')
    .first()
    .click({ modifiers: ['Control'] });
  await expect(bannerText).toHaveText('Select one cue to edit it');
  await expect(
    page
      .getByRole('group', { name: 'Color swatches' })
      .getByRole('button', { name: 'Red', exact: true }),
  ).toBeDisabled();
  // The plan has no value controls of its own.
  await expect(page.getByTestId('plan-quick-controls')).toHaveCount(0);
  await shots(page, '4-many');

  // The Live tab: edits go to Live again.
  await row('3').getByRole('gridcell').first().click();
  await expect(bannerText).toHaveText('→ Cue 3');
  await cuelistTab(page, 'Live').click();
  await expect(bannerText).toHaveText('→ Live');
  await expect(cuelistTab(page, 'Live')).toHaveAttribute('aria-selected', 'true');
  await expect(plan.first()).toHaveAttribute('data-mode', 'live');
  const before = await cueOf('3');
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Blue', exact: true })
    .click();
  await expect
    .poll(
      async () =>
        Object.keys(
          (await admin.request('GET', '/programmer', { schema: programmerSchema })).values,
        ).length,
    )
    .toBe(2);
  await expect
    .poll(
      async () => {
        const [dimmer, r, g, b] = (await readUniverse(page)).slice(0, 4) as [
          number,
          number,
          number,
          number,
        ];
        return dimmer === 255 && r < 30 && g < 60 && b > 200;
      },
      { timeout: 8000 },
    )
    .toBe(true);
  expect(await cueOf('3')).toEqual(before);
  await shots(page, '5-live');
});
