import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { setTheme } from './menu.js';

/**
 * Feedback from a Windows build: the Clock panel, the master faders' thumb hit area, and Box
 * select as the 2D plan's default tool. (The Planning Center items live in zz-m8-pco.spec.ts.)
 *
 * Runs on its own server (FakeEngine) on E2E_PORT + 9. Screenshots go to E2E_SHOTS when it is
 * set, in the dark and light themes at 1366x768.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 9;
const BASE = `http://127.0.0.1:${PORT}`;
const DESKTOP = { width: 1366, height: 768 };

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-winfb-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
  });
  await server.app.ready();
  const pin = (secret: string) => ({ kind: 'pin' as const, secret });
  await server.services.auth.bootstrapAdmin({ name: 'Admin', credential: pin('1234') });
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: pin('2468'),
  });
  await server.listen();

  // A show with one cuelist, so the Service and Playback panels have something to run.
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Hall' })) as { id: string };
  const show = (await client.rawCommand('show.create', { name: 'Sunday', venueId: venue.id })) as {
    id: string;
  };
  await client.rawCommand('show.open', { showId: show.id });
  const list = (await client.rawCommand('cuelist.create', { name: 'Service' })) as { id: string };
  await client.rawCommand('cue.create', { cuelistId: list.id, number: '1', name: 'Welcome' });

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
  await page.screenshot({ path: `${SHOTS}/winfb-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('menubar')).toBeVisible();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  // The saved layout arrives a moment after the menu bar: wait for it before closing.
  await expect(close.first()).toBeVisible();
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

// ---- Clock ---------------------------------------------------------------------------------

test('an Operator can add the Clock: big, on the second, locale or 24 h, server time', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Sarah', '2468');
  await closeAllPanels(page);

  // It is in the Run group of the Add panel menu, for an Operator.
  await page.getByRole('button', { name: 'Add panel' }).click();
  const menu = page.getByTestId('add-panel-menu');
  const run = menu.getByRole('group', { name: 'Run the show' });
  await expect(run.getByRole('menuitem', { name: /^Clock/ })).toBeVisible();
  await run.getByRole('menuitem', { name: /^Clock/ }).click();

  const time = page.getByTestId('clock-time');
  await expect(time).toBeVisible();
  await expect(time).toHaveText(/^\d{1,2}:\d{2}:\d{2}(\s?[AP]M)?$/);
  await expect(page.getByTestId('clock-date')).toBeVisible();
  // The server answered: it says so.
  await expect(page.getByTestId('clock-source')).toHaveText('Synced to the Beacon server');
  await expect(time).toHaveAttribute('data-source', 'server');

  // Big: the type fills a good part of the panel.
  const face = (await page.getByTestId('clock-face').boundingBox())!;
  const digits = (await time.boundingBox())!;
  expect(digits.height).toBeGreaterThan(face.height * 0.3);
  expect(digits.width).toBeGreaterThan(face.width * 0.5);
  expect(digits.width).toBeLessThanOrEqual(face.width);
  await shot(page, 'clock-dark-1366');

  // It scales with the panel: a narrower window gives a smaller clock, and it still fits.
  await page.setViewportSize({ width: 700, height: 500 });
  await expect
    .poll(async () => (await time.boundingBox())?.width ?? 0)
    .toBeLessThan(digits.width * 0.8);
  const small = (await time.boundingBox())!;
  const smallFace = (await page.getByTestId('clock-face').boundingBox())!;
  expect(small.width).toBeLessThanOrEqual(smallFace.width);
  await page.setViewportSize(DESKTOP);

  // The seconds change exactly on the second: sample when the text changes (same machine, so
  // the server and the browser agree to a few ms).
  const changes = await page.evaluate(
    () =>
      new Promise<number[]>((resolve) => {
        const node = document.querySelector('[data-testid="clock-time"]')!;
        const stamps: number[] = [];
        const observer = new MutationObserver(() => {
          stamps.push(Date.now() % 1000);
          if (stamps.length >= 4) {
            observer.disconnect();
            resolve(stamps);
          }
        });
        observer.observe(node, { childList: true, characterData: true, subtree: true });
      }),
  );
  for (const ms of changes) expect(ms).toBeLessThan(150);

  // 24 h forces the hours to two digits with no AM/PM; the choice stays when the panel reloads.
  await page.getByRole('button', { name: '24 h' }).click();
  await expect(time).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  await expect(page.getByRole('button', { name: '24 h' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '12 h' }).click();
  await expect(time).toHaveText(/^\d{1,2}:\d{2}:\d{2}\s?[AP]M$/);
  await page.getByRole('button', { name: 'Auto' }).click();

  // The date can be hidden.
  await page.getByRole('checkbox', { name: 'Show date' }).uncheck();
  await expect(page.getByTestId('clock-date')).toHaveCount(0);
  await page.getByRole('checkbox', { name: 'Show date' }).check();

  await setTheme(page, 'Light');
  await shot(page, 'clock-light-1366');
  await setTheme(page, 'Dark');
});

test('the Clock keeps its settings in the saved layout', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^Clock/);
  await page.getByRole('button', { name: '24 h' }).click();
  await page.getByRole('checkbox', { name: 'Show date' }).uncheck();
  // The layout is saved shortly after a change; a reload restores it.
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId('clock-time')).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  await expect(page.getByTestId('clock-date')).toHaveCount(0);
});

// ---- Fader thumb ---------------------------------------------------------------------------

/** The thumb of a fader (its second child) and the fader itself. */
async function geometry(slider: Locator) {
  const box = (await slider.boundingBox())!;
  const thumb = (await slider.locator('> div').nth(1).boundingBox())!;
  return { box, thumb };
}

/** Is the point on the fader (and not under something else)? */
function hits(slider: Locator, x: number, y: number): Promise<boolean> {
  return slider.evaluate(
    (node, point) => {
      const top = document.elementFromPoint(point.x, point.y);
      return !!top && node.contains(top);
    },
    { x, y },
  );
}

const percent = async (slider: Locator) => Number(await slider.getAttribute('aria-valuenow'));

test('the whole master fader thumb can be grabbed at 0 % and 100 %', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^Playback/);
  const slider = page.getByRole('slider', { name: 'Grand Master' });
  await expect(slider).toBeVisible();

  // At 100 % (the default) the thumb sits inside the fader's box, whole, not half outside it.
  await expect.poll(() => percent(slider)).toBe(100);
  let { box, thumb } = await geometry(slider);
  expect(thumb.y).toBeGreaterThanOrEqual(box.y - 0.5);
  expect(thumb.y + thumb.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
  expect(thumb.x).toBeGreaterThanOrEqual(box.x - 0.5);
  expect(thumb.x + thumb.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  await shot(page, 'faders-100-dark-1366');

  // Every part of the circle is a hit: the top (the outer half), the sides and the bottom.
  const cx = thumb.x + thumb.width / 2;
  const cy = thumb.y + thumb.height / 2;
  const r = thumb.width / 2;
  for (const [dx, dy] of [
    [0, -r + 3],
    [0, r - 3],
    [-r + 3, 0],
    [r - 3, 0],
    [0.7 * (r - 3), -0.7 * (r - 3)],
  ] as const) {
    expect(await hits(slider, cx + dx, cy + dy)).toBe(true);
  }

  // Grab the outer half (the top of the circle) at 100 % and drag down to the middle...
  await page.mouse.move(cx, thumb.y + 3);
  await page.mouse.down();
  await page.mouse.move(cx, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => percent(slider)).toBeGreaterThan(35);
  expect(await percent(slider)).toBeLessThan(65);

  // ...and drag it to the bottom end: 0 %.
  ({ box, thumb } = await geometry(slider));
  await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(cx, box.y + box.height + 40, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => percent(slider)).toBe(0);

  // At 0 % the thumb is inside the box as well and its outer half (the bottom) is grabbable.
  ({ box, thumb } = await geometry(slider));
  expect(thumb.y + thumb.height).toBeLessThanOrEqual(box.y + box.height + 0.5);
  expect(thumb.y).toBeGreaterThanOrEqual(box.y - 0.5);
  const cy0 = thumb.y + thumb.height / 2;
  for (const [dx, dy] of [
    [0, r - 3],
    [0, -r + 3],
    [-r + 3, 0],
    [r - 3, 0],
  ] as const) {
    expect(await hits(slider, cx + dx, cy0 + dy)).toBe(true);
  }
  await shot(page, 'faders-0-dark-1366');
  await page.mouse.move(cx, thumb.y + thumb.height - 3);
  await page.mouse.down();
  await page.mouse.move(cx, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => percent(slider)).toBeGreaterThan(35);
  expect(await percent(slider)).toBeLessThan(65);

  // Keyboard: Home and End reach both ends.
  await slider.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => percent(slider)).toBe(0);
  await page.keyboard.press('End');
  await expect.poll(() => percent(slider)).toBe(100);

  // The thumb does not cover the readout above it or the title below.
  const level = page.locator('[data-fader="grand"] output, [data-fader] output').first();
  if ((await level.count()) > 0) {
    const out = (await level.boundingBox())!;
    thumb = (await geometry(slider)).thumb;
    expect(thumb.y).toBeGreaterThanOrEqual(out.y + out.height - 0.5);
  }

  await setTheme(page, 'Light');
  await shot(page, 'faders-100-light-1366');
  await setTheme(page, 'Dark');
});

test('the horizontal Grand Master in the Service panel has the whole thumb in its box', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^Service/);
  const slider = page.getByRole('slider', { name: 'Grand Master' });
  await expect(slider).toBeVisible();
  await expect.poll(() => percent(slider)).toBe(100);

  let { box, thumb } = await geometry(slider);
  expect(thumb.x + thumb.width).toBeLessThanOrEqual(box.x + box.width + 0.5);
  expect(thumb.y).toBeGreaterThanOrEqual(box.y - 0.5);
  const cy = thumb.y + thumb.height / 2;
  // The right half of the circle, the part that used to hang outside the box.
  expect(await hits(slider, thumb.x + thumb.width - 3, cy)).toBe(true);
  await page.mouse.move(thumb.x + thumb.width - 3, cy);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, cy, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => percent(slider)).toBeGreaterThan(35);
  expect(await percent(slider)).toBeLessThan(65);

  await slider.focus();
  await page.keyboard.press('Home');
  await expect.poll(() => percent(slider)).toBe(0);
  ({ box, thumb } = await geometry(slider));
  expect(thumb.x).toBeGreaterThanOrEqual(box.x - 0.5);
  // The left half of the circle at 0 %.
  expect(await hits(slider, thumb.x + 3, thumb.y + thumb.height / 2)).toBe(true);
  await page.mouse.move(thumb.x + 3, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, thumb.y + thumb.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => percent(slider)).toBeGreaterThan(35);
  await shot(page, 'service-fader-dark-1366');
});

// ---- 2D plan -------------------------------------------------------------------------------

const viewOf = async (canvas: Locator) => {
  const [x, y, scale] = ((await canvas.getAttribute('data-view')) ?? '0,0,1')
    .split(',')
    .map(Number);
  return { x: x ?? 0, y: y ?? 0, scale: scale ?? 1 };
};

test('the 2D plan starts on Box select and still pans with Space, middle-drag and touch', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^2D Plan/);

  const tools = page.getByRole('group', { name: 'Pointer tool' });
  await expect(tools.getByRole('button').first()).toHaveAccessibleName(/^Box select/);
  await expect(tools.getByRole('button', { name: /^Box select/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(tools.getByRole('button', { name: /^Pan and select/ })).toHaveAttribute(
    'aria-pressed',
    'false',
  );

  const canvas = page.getByTestId('plan-canvas');
  const wrap = page.getByTestId('plan-canvas-wrap');
  await expect(canvas).toHaveAttribute('data-view', /\d/);
  await expect(canvas).toHaveCSS('cursor', 'crosshair');
  await shot(page, 'plan-box-default-dark-1366');
  const area = (await canvas.boundingBox())!;
  const cx = area.x + area.width / 2;
  const cy = area.y + area.height / 2;

  // A plain drag on empty space is a box select: the view stays put.
  const start = await viewOf(canvas);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 120, cy + 60, { steps: 6 });
  await page.mouse.up();
  expect(await viewOf(canvas)).toEqual(start);

  // Space + drag pans (and shows the grab cursor while Space is held).
  await wrap.focus();
  await page.keyboard.down(' ');
  await expect(canvas).toHaveCSS('cursor', 'grab');
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 90, cy + 40, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up(' ');
  const spaced = await viewOf(canvas);
  expect(spaced.x - start.x).toBeGreaterThan(60);
  expect(spaced.y - start.y).toBeGreaterThan(20);
  expect(spaced.scale).toBe(start.scale);
  await expect(canvas).toHaveCSS('cursor', 'crosshair');

  // Middle-drag pans.
  await page.mouse.move(cx, cy);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(cx - 70, cy - 30, { steps: 6 });
  await page.mouse.up({ button: 'middle' });
  const middled = await viewOf(canvas);
  expect(spaced.x - middled.x).toBeGreaterThan(40);
  expect(spaced.y - middled.y).toBeGreaterThan(10);

  // The scroll wheel zooms.
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await viewOf(canvas)).scale).toBeGreaterThan(middled.scale);

  // Two fingers drag to pan, on a touch screen.
  const cdp = await page.context().newCDPSession(page);
  const before = await viewOf(canvas);
  const finger = (id: number, x: number, y: number) => ({ id, x, y });
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [finger(1, cx - 40, cy), finger(2, cx + 40, cy)],
  });
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        finger(1, cx - 40 + step * 10, cy + step * 5),
        finger(2, cx + 40 + step * 10, cy + step * 5),
      ],
    });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const touched = await viewOf(canvas);
  expect(touched.x - before.x).toBeGreaterThan(30);
  expect(touched.y - before.y).toBeGreaterThan(10);

  // The tool can still be switched to Pan and select.
  await tools.getByRole('button', { name: /^Pan and select/ }).click();
  await expect(canvas).toHaveCSS('cursor', 'grab');
  const panStart = await viewOf(canvas);
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 80, cy, { steps: 6 });
  await page.mouse.up();
  expect((await viewOf(canvas)).x - panStart.x).toBeGreaterThan(50);

  await setTheme(page, 'Light');
  await shot(page, 'plan-light-1366');
  await setTheme(page, 'Dark');
});
