import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab } from './dock.js';
import { openSettings, closeSettings, setTheme, settingsWindow } from './menu.js';

/**
 * Cuelist playback: cues before the running one stay green, Pause freezes the fade and Resume
 * carries on, Back recedes the cue it leaves, Back on the first cue does what the cuelist (or the
 * general setting) says, and a Release in the middle of a fade-in starts from where the fade had
 * got to. Own server with the real engine (the shared one has the FakeEngine, which does not
 * fade) on E2E_PORT + 9.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 9;
const BASE = `http://127.0.0.1:${PORT}`;
const FADE = 6;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-cues3-'));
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

test.use({ baseURL: BASE, viewport: { width: 1366, height: 768 } });

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/cues3-${name}.png` });
}

const idList = z.array(z.object({ id: z.string() }));

function layoutOf(left: { id: string; params?: Record<string, unknown> }, right: { id: string }) {
  const panel = (p: { id: string; params?: Record<string, unknown> }) => ({
    id: p.id,
    contentComponent: p.id,
    ...(p.params ? { params: p.params } : {}),
    title: p.id,
  });
  return {
    grid: {
      root: {
        type: 'branch',
        data: [
          { type: 'leaf', data: { views: [left.id], activeView: left.id, id: '1' }, size: 683 },
          { type: 'leaf', data: { views: [right.id], activeView: right.id, id: '2' }, size: 683 },
        ],
        size: 700,
      },
      width: 1366,
      height: 700,
      orientation: 'HORIZONTAL',
    },
    panels: { [left.id]: panel(left), [right.id]: panel(right) },
    activeGroup: '1',
  };
}

/** Cuelists of four cues that fade for FADE seconds; the last two choose what Back does on cue 1. */
async function seed(): Promise<BeaconClient> {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Sunday', venueId: venue.id })) as {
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
  const specs: [string, Record<string, unknown>][] = [
    ['Worship Set', {}],
    ['Release Set', { backFromFirst: 'release' }],
    ['Last Set', { backFromFirst: 'last' }],
  ];
  for (const [name, extra] of specs) {
    const list = (await admin.rawCommand('cuelist.create', {
      name,
      releaseTimeSec: FADE,
      ...extra,
    })) as { id: string };
    for (let n = 1; n <= 4; n++) {
      const cue = (await admin.rawCommand('cue.create', {
        cuelistId: list.id,
        number: String(n),
        name: `${name} ${n}`,
      })) as { id: string };
      await admin.rawCommand('cue.update', {
        cueId: cue.id,
        values: Object.fromEntries(
          fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: n % 2 ? 1 : 0.5 } }]),
        ),
      });
      await admin.rawCommand('cue.setTiming', { cueId: cue.id, timing: { fadeSec: FADE } });
    }
  }
  return admin;
}

async function open(page: Page): Promise<void> {
  const admin = await seed();
  await admin.saveCurrentLayout({
    dockview: layoutOf({ id: 'cuelistTabs', params: { layout: 'vertical' } }, { id: 'playback' }),
    popouts: [],
    savedAt: new Date().toISOString(),
  } as never);
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await expect(cuelistTab(page, 'Worship Set')).toBeVisible();
}

const rowOf = (page: Page, n: number) => page.locator(`[role="row"][data-number="${n}"]`);
const tools = (page: Page) => page.getByRole('toolbar', { name: 'Cue sheet tools' });
const fillOf = (row: Locator) => row.getByTestId('cue-fill');
const amount = async (row: Locator): Promise<number> =>
  Number((await fillOf(row).getAttribute('data-amount')) ?? 'NaN');

async function press(
  page: Page,
  action: 'GO' | 'Back' | 'Pause' | 'Resume' | 'Release',
  list: string,
) {
  await tools(page)
    .getByRole('button', { name: `${action} ${list}` })
    .click();
}

test('cues before the running one are solid green, the running one fills over its fade', async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  await press(page, 'GO', 'Worship Set');
  await press(page, 'GO', 'Worship Set');
  await press(page, 'GO', 'Worship Set');
  await expect(rowOf(page, 3)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  for (const n of [1, 2]) {
    await expect(rowOf(page, n)).toHaveAttribute('data-done', 'true');
    await expect(fillOf(rowOf(page, n))).toHaveAttribute('data-amount', '1.000');
    await expect(fillOf(rowOf(page, n))).toHaveAttribute('data-kind', 'done');
  }
  // The running cue is still part way through its fade; the one after it has nothing.
  await expect.poll(() => amount(rowOf(page, 3))).toBeGreaterThan(0);
  expect(await amount(rowOf(page, 3))).toBeLessThan(0.99);
  await expect(fillOf(rowOf(page, 4))).toHaveCount(0);
  await expect(rowOf(page, 4)).not.toHaveAttribute('data-done', 'true');
  // It ends solid green, with its predecessors.
  await expect
    .poll(() => amount(rowOf(page, 3)), { timeout: 12_000 })
    .toBeGreaterThanOrEqual(0.999);
  // Selecting a played row keeps its green and adds the border (the selection is its own mark).
  await rowOf(page, 1).getByRole('gridcell').first().click();
  await expect(rowOf(page, 1)).toHaveAttribute('aria-selected', 'true');
  await expect(fillOf(rowOf(page, 1))).toHaveAttribute('data-amount', '1.000');
});

test('Pause freezes the fade and the fill, Resume carries on, GO while paused resumes', async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  await press(page, 'GO', 'Worship Set');
  await expect.poll(() => amount(rowOf(page, 1))).toBeGreaterThan(0.25);
  await press(page, 'Pause', 'Worship Set');
  await expect(rowOf(page, 1)).toHaveAttribute('data-paused', 'true');
  await expect(page.getByTestId('tab-paused')).toBeVisible();
  await expect(tools(page).getByRole('button', { name: 'Resume Worship Set' })).toBeVisible();
  await page.mouse.move(2, 2);
  const frozen = await amount(rowOf(page, 1));
  await shot(page, 'paused-dark');
  await page.waitForTimeout(2000);
  const later = await amount(rowOf(page, 1));
  // Two seconds of a six second fade would be a third; a frozen one moves by at most a frame.
  expect(Math.abs(later - frozen)).toBeLessThan(0.02);
  await expect(rowOf(page, 1)).toHaveAttribute('data-paused', 'true');

  await press(page, 'Resume', 'Worship Set');
  await expect(rowOf(page, 1)).not.toHaveAttribute('data-paused', 'true');
  await expect(page.getByTestId('tab-paused')).toHaveCount(0);
  await expect.poll(() => amount(rowOf(page, 1)), { timeout: 8000 }).toBeGreaterThan(later + 0.1);
  await expect
    .poll(() => amount(rowOf(page, 1)), { timeout: 12_000 })
    .toBeGreaterThanOrEqual(0.999);

  // GO on a paused cuelist only resumes it: the next GO advances.
  await press(page, 'GO', 'Worship Set');
  await expect(rowOf(page, 2)).toHaveAttribute('data-live', 'true');
  await expect.poll(() => amount(rowOf(page, 2))).toBeGreaterThan(0.2);
  await press(page, 'Pause', 'Worship Set');
  await expect(rowOf(page, 2)).toHaveAttribute('data-paused', 'true');
  await page.getByRole('button', { name: 'GO Worship Set' }).first().click();
  await expect(rowOf(page, 2)).not.toHaveAttribute('data-paused', 'true');
  await expect(rowOf(page, 2)).toHaveAttribute('data-live', 'true');
  await expect(rowOf(page, 3)).not.toHaveAttribute('data-live', 'true');
});

test('Back recedes the cue it leaves and lands on the cue before as solid green', async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  await press(page, 'GO', 'Worship Set');
  await press(page, 'GO', 'Worship Set');
  await expect(rowOf(page, 2)).toHaveAttribute('data-live', 'true');
  await expect
    .poll(() => amount(rowOf(page, 2)), { timeout: 12_000 })
    .toBeGreaterThanOrEqual(0.999);
  await press(page, 'Back', 'Worship Set');
  await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  // The cue landed on is solid; the one it left is a green fill that shrinks.
  await expect(fillOf(rowOf(page, 1))).toHaveAttribute('data-amount', '1.000');
  await expect(fillOf(rowOf(page, 2))).toHaveAttribute('data-kind', 'back');
  // It starts from full (the first frame can read exactly 1) and shrinks from there.
  expect(await amount(rowOf(page, 2))).toBeLessThanOrEqual(1);
  await expect.poll(() => amount(rowOf(page, 2)), { timeout: 8000 }).toBeLessThan(0.8);
  await shot(page, 'back-receding-dark');
  // Gone at the end, and nothing after cue 2 is green.
  await expect(fillOf(rowOf(page, 2))).toHaveCount(0, { timeout: 12_000 });
  await expect(fillOf(rowOf(page, 1))).toHaveAttribute('data-amount', '1.000');
});

test('Back on the first cue: the cuelist chooses, else the general setting', async ({ page }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  const backFromOne = async (list: string) => {
    await cuelistTab(page, list).click();
    await press(page, 'GO', list);
    await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
    await press(page, 'Back', list);
  };

  // "Release Set" releases: no cue is running afterwards.
  await backFromOne('Release Set');
  await expect(rowOf(page, 1)).not.toHaveAttribute('data-live', 'true');
  await expect(fillOf(rowOf(page, 1))).toHaveCount(0, { timeout: 14_000 });

  // "Last Set" goes to its last cue.
  await backFromOne('Last Set');
  await expect(rowOf(page, 4)).toHaveAttribute('data-live', 'true');

  // The default cuelist follows the general setting: it stays by default ...
  await cuelistTab(page, 'Worship Set').click();
  await press(page, 'GO', 'Worship Set');
  await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
  await press(page, 'Back', 'Worship Set');
  await page.waitForTimeout(800);
  await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
  await expect(rowOf(page, 4)).not.toHaveAttribute('data-live', 'true');

  // ... and goes to the last cue once the general setting says so.
  const window = await openSettings(page, 'Setup', 'General settings');
  await shot(page, 'settings-dark');
  await window.getByLabel('Back on the first cue').selectOption('last');
  await window.getByRole('button', { name: 'Save' }).click();
  await expect(window.getByText('Unsaved changes')).toHaveCount(0);
  await closeSettings(page);
  await cuelistTab(page, 'Worship Set').click();
  await press(page, 'Back', 'Worship Set');
  await expect(rowOf(page, 4)).toHaveAttribute('data-live', 'true');
  await expect(settingsWindow(page)).toHaveCount(0);
});

test('Release in the middle of a fade-in drains from where it had got to, never from full', async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  await press(page, 'GO', 'Worship Set');
  await expect.poll(() => amount(rowOf(page, 1))).toBeGreaterThan(0.3);
  await press(page, 'Release', 'Worship Set');
  await page.mouse.move(2, 2);
  // The engine applies the Release at its next frame; until then the fade-in is still rising.
  await expect(fillOf(rowOf(page, 1))).toHaveAttribute('data-kind', 'out');
  const samples: number[] = [];
  for (let i = 0; i < 12; i++) {
    if ((await fillOf(rowOf(page, 1)).count()) === 0) break;
    samples.push(await amount(rowOf(page, 1)));
    await page.waitForTimeout(100);
  }
  expect(samples.length).toBeGreaterThan(3);
  // The first frame after Release is about where the fade-in stopped (a six second fade moves
  // under 4 % in 250 ms), never near 100 %.
  expect(Math.max(...samples)).toBeLessThan(0.55);
  for (let i = 1; i < samples.length; i++) {
    expect(samples[i] ?? 0).toBeLessThanOrEqual((samples[i - 1] ?? 0) + 1e-6);
  }
  await expect(fillOf(rowOf(page, 1))).toHaveCount(0, { timeout: 14_000 });
});

test('screenshots: mid-fade, paused and settings in the dark, dim and light themes', async ({
  page,
}) => {
  test.skip(!SHOTS, 'only with E2E_SHOTS');
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  await open(page);
  for (const [theme, tag] of [
    ['Dark', 'dark'],
    ['Dim (stage)', 'dim'],
    ['Light', 'light'],
  ] as const) {
    await setTheme(page, theme);
    await press(page, 'Release', 'Worship Set');
    await expect(fillOf(rowOf(page, 1))).toHaveCount(0, { timeout: 14_000 });
    await press(page, 'GO', 'Worship Set');
    await press(page, 'GO', 'Worship Set');
    await press(page, 'GO', 'Worship Set');
    await expect.poll(() => amount(rowOf(page, 3))).toBeGreaterThan(0.4);
    await page.mouse.move(2, 2);
    await shot(page, `midfade-${tag}`);
    await rowOf(page, 2).hover();
    await shot(page, `midfade-hover-${tag}`);
    await rowOf(page, 1).getByRole('gridcell').first().click();
    await page.mouse.move(2, 2);
    await shot(page, `midfade-selected-${tag}`);
    await press(page, 'Pause', 'Worship Set');
    await page.mouse.move(2, 2);
    await shot(page, `paused-${tag}`);
    await press(page, 'Resume', 'Worship Set');
    await openSettings(page, 'Setup', 'General settings');
    await shot(page, `settings-${tag}`);
    await closeSettings(page);
  }
});
