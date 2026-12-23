import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine, FakeMidiDriver, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/**
 * The top bar's alert for MIDI devices that are plugged in but not set up: the bell and its count
 * (pushed over the WebSocket, no polling), the list with Set up (the Consoles page with the
 * add-surface dialog prefilled) and Dismiss (remembered, undone from the Consoles page), and
 * nothing at all for a role that may not configure surfaces.
 *
 * Own server with a fake MIDI driver on E2E_PORT + 11. Screenshots (`ux3-` prefix) when
 * E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 11;
const BASE = `http://127.0.0.1:${PORT}`;
const APC = 'APC mini mk2 MIDI 1 28:0';

const driver = new FakeMidiDriver();
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-ux3c-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
    surfaces: { midiDriver: driver },
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: { kind: 'pin', secret: '2468' },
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
test.describe.configure({ mode: 'serial' });

async function shots(page: Page, name: string, target?: Locator): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const value of ['dark', 'light']) {
    await page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
    const path = `${SHOTS}/ux3-${name}-${value}.png`;
    if (target) await target.screenshot({ path });
    else await page.screenshot({ path });
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
}

async function signIn(page: Page, name: string, pin: string, hash = '#/patch'): Promise<void> {
  await page.goto(`/${hash}`);
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('top-bar')).toBeVisible();
}

test('a plugged-in device shows a bell; Set up opens the Consoles page with it prefilled', async ({
  page,
}) => {
  await signIn(page, 'Admin', '1234');
  const bell = page.getByTestId('pending-consoles');
  await expect(bell).toHaveCount(0);
  // The page has loaded what was already plugged in (a device found by that first load is not
  // "new", so it gets the bell but no toast).
  await page.waitForLoadState('networkidle');

  // The device is plugged in while the page is open: the bell and a toast appear on their own.
  driver.plug(APC);
  await expect(bell).toBeVisible();
  await expect(bell).toHaveAttribute('data-count', '1');
  await expect(
    page.getByText('APC mini mk2 MIDI 1 is plugged in but not set up yet.'),
  ).toBeVisible();
  await expect(bell).toHaveAccessibleName('1 console waiting to be set up');

  await bell.click();
  const list = page.getByTestId('pending-consoles-list');
  await expect(list).toContainText('APC mini mk2 MIDI 1 — not set up');
  await expect(list).toContainText('Looks like Akai APC mini mk2.');
  // It is drawn on top of the page, not clipped by the bar it hangs from.
  const hit = await list.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const top = document.elementFromPoint(box.x + box.width / 2, box.y + 8);
    return el.contains(top);
  });
  expect(hit).toBe(true);
  await shots(page, 'pending-console');

  // The bell sits after Show Lock, so the page buttons stay centered between Help and Show Lock.
  const [lock, bellBox] = await Promise.all([
    page.getByRole('button', { name: 'Show unlocked' }).boundingBox(),
    bell.boundingBox(),
  ]);
  expect(bellBox?.x ?? 0).toBeGreaterThanOrEqual((lock?.x ?? 0) + (lock?.width ?? 0));

  await list.getByRole('button', { name: 'Set up APC mini mk2 MIDI 1' }).click();
  await expect(page).toHaveURL(/#\/consoles/);
  const dialog = page.getByRole('dialog', { name: 'Add control surface' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('MIDI input port')).toHaveValue(APC);
  await expect(dialog.getByLabel('MIDI output port')).toHaveValue(APC);
  await expect(dialog.getByLabel('Device template')).toHaveValue('akai-apc-mini-mk2');
  await expect(dialog.getByLabel('Name')).toHaveValue('Akai APC mini mk2');
  await shots(page, 'pending-console-setup');

  // Saving it sets the device up: the bell goes.
  await dialog.getByRole('button', { name: 'Add surface' }).click();
  await expect(bell).toHaveCount(0);
});

test('Dismiss ignores a device for good, and the Consoles page can take that back', async ({
  page,
}) => {
  const other = 'Mystery Box MIDI 1 32:0';
  driver.plug(other);
  await signIn(page, 'Admin', '1234');
  const bell = page.getByTestId('pending-consoles');
  await expect(bell).toHaveAttribute('data-count', '1');
  await bell.click();
  await page.getByRole('button', { name: 'Dismiss Mystery Box MIDI 1' }).click();
  await expect(bell).toHaveCount(0);

  // Still gone after a reload: it is remembered by the server, not in this browser.
  await page.reload();
  await expect(page.getByTestId('top-bar')).toBeVisible();
  await expect(bell).toHaveCount(0);

  await page.goto('/#/consoles');
  const ignored = page.getByTestId('ignored-devices');
  await expect(ignored).toContainText('Mystery Box MIDI 1');
  await expect(ignored).toContainText('plugged in');
  await shots(page, 'ignored-devices');
  await ignored.getByRole('button', { name: 'Stop ignoring Mystery Box MIDI 1' }).click();
  await expect(ignored).toHaveCount(0);
  await expect(bell).toHaveAttribute('data-count', '1');
  driver.unplug(other);
  await expect(bell).toHaveCount(0);
});

test('a role that may not configure surfaces sees no alert at all', async ({ page }) => {
  driver.plug('Another Pad MIDI 1 40:0');
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByRole('button', { name: 'Show unlocked' })).toBeVisible();
  await expect(page.getByTestId('pending-consoles')).toHaveCount(0);
  // Nor is the list reachable through the API.
  const response = await page.request.get('/api/v1/surfaces/pending');
  expect(response.status()).toBe(403);
});

for (const width of [1024, 1366]) {
  test(`with the bell showing, the pages still sit between Help and Show Lock at ${width}px`, async ({
    page,
  }) => {
    const device = 'Bar Test Pad MIDI 1 50:0';
    driver.plug(device);
    await page.setViewportSize({ width, height: 768 });
    await signIn(page, 'Admin', '1234');
    await expect(page.getByTestId('pending-consoles')).toBeVisible();
    const help = page.getByRole('menubar').getByRole('menuitem', { name: 'Help', exact: true });
    const [nav, helpBox, lock] = await Promise.all([
      page.getByTestId('page-nav').boundingBox(),
      help.boundingBox(),
      page.getByRole('button', { name: 'Show unlocked' }).boundingBox(),
    ]);
    if (!nav || !helpBox || !lock) throw new Error('top bar not laid out');
    expect(nav.x).toBeGreaterThanOrEqual(helpBox.x + helpBox.width);
    expect(nav.x + nav.width).toBeLessThanOrEqual(lock.x);
    const gapCenter = (helpBox.x + helpBox.width + lock.x) / 2;
    expect(Math.abs(nav.x + nav.width / 2 - gapCenter)).toBeLessThanOrEqual(4);
    const fits = await page
      .getByTestId('top-bar')
      .evaluate((el) => el.scrollWidth <= el.clientWidth);
    expect(fits).toBe(true);
    // Nor at the widths in between, on the page with the longest name and with
    // a long show name.
    if (width === 1366) {
      await page.getByTestId('page-tab-consoles').click();
      await page
        .getByTestId('top-bar-end')
        .getByText('No show open')
        .evaluate((el) => (el.textContent = 'Sunday Morning Worship Service'));
      const tooWide: number[] = [];
      for (let w = 1024; w <= 2200; w += 28) {
        await page.setViewportSize({ width: w, height: 768 });
        const over = await page
          .getByTestId('top-bar')
          .evaluate((el) => el.scrollWidth > el.clientWidth);
        if (over) tooWide.push(w);
      }
      expect(tooWide).toEqual([]);
    }
    driver.unplug(device);
  });
}
