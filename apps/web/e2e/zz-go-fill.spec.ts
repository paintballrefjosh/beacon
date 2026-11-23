import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab } from './dock.js';
import { setTheme } from './menu.js';

/**
 * GO fills the cue green from left to right over its fade, in every way of pressing GO and in
 * every theme. The earlier e2e read the fill's `data-amount`; this one looks at what is drawn: it
 * takes a screenshot of the row or card and counts the pixels that differ from an idle one, so a
 * fill that exists in the DOM but cannot be seen (too faint, covered, clipped) fails here.
 *
 * Own server with the real engine (the shared one has the FakeEngine, which does not fade) on
 * E2E_PORT + 9.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 9;
/** GO_FILL_BASE points the test at an already running server (a packaged build) instead. */
const EXTERNAL = process.env['GO_FILL_BASE'];
const BASE = EXTERNAL ?? `http://127.0.0.1:${PORT}`;
const FADE = 3;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  if (EXTERNAL) return;
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-gofill-'));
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
  await page.screenshot({ path: `${SHOTS}/gofill-${name}.png` });
}

const idList = z.array(z.object({ id: z.string() }));

/** A dockview layout with two side-by-side groups, each holding one panel. */
function layoutOf(
  left: { id: string; params?: Record<string, unknown> },
  right: { id: string; params?: Record<string, unknown> },
) {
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
          {
            type: 'leaf',
            data: { views: [left.id], activeView: left.id, id: '1' },
            size: 683,
          },
          {
            type: 'leaf',
            data: { views: [right.id], activeView: right.id, id: '2' },
            size: 683,
          },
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

interface Seed {
  admin: BeaconClient;
  lists: Record<string, string>;
}

/** A show with two cuelists of cues that fade for FADE seconds (and a cue that snaps). */
async function seed(): Promise<Seed> {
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
  const lists: Record<string, string> = {};
  for (const name of ['Worship Set', 'Offering']) {
    const list = (await admin.rawCommand('cuelist.create', { name, releaseTimeSec: FADE })) as {
      id: string;
    };
    lists[name] = list.id;
    for (let n = 1; n <= 5; n++) {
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
  return { admin, lists };
}

async function signIn(page: Page): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
}

/**
 * The colours of a strip of pixels near the top of a row or card, one `[r, g, b]` per pixel
 * column, as drawn (a screenshot decoded in the page).
 */
async function strip(page: Page, target: Locator): Promise<number[][]> {
  const png = (await target.screenshot({ type: 'png' })).toString('base64');
  return page.evaluate(async (data) => {
    const blob = await (await fetch(`data:image/png;base64,${data}`)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    context.drawImage(bitmap, 0, 0);
    const pixels = context.getImageData(0, 4, bitmap.width, 1).data;
    const out: number[][] = [];
    for (let x = 0; x < bitmap.width; x++) {
      out.push([pixels[x * 4] ?? 0, pixels[x * 4 + 1] ?? 0, pixels[x * 4 + 2] ?? 0]);
    }
    return out;
  }, png);
}

const distance = (a: number[], b: number[]): number =>
  Math.max(
    Math.abs((a[0] ?? 0) - (b[0] ?? 0)),
    Math.abs((a[1] ?? 0) - (b[1] ?? 0)),
    Math.abs((a[2] ?? 0) - (b[2] ?? 0)),
  );

/** What the eye needs: a fill must differ from the idle background by at least this much. */
const VISIBLE = 24;
/** Skip the 3 px running marker on the left edge. */
const EDGE = 8;

/**
 * How much of a cue's width is visibly filled, 0..1, compared with an idle one, plus how much
 * the fill differs from the idle colour at its strongest.
 */
async function drawnFill(
  page: Page,
  target: Locator,
  idle: Locator,
): Promise<{ fraction: number; contrast: number; visible: number }> {
  const reference = (await strip(page, idle))[EDGE] ?? [0, 0, 0];
  const pixels = await strip(page, target);
  // A row can be wider than the panel that scrolls it: only its visible part is drawn.
  const visiblePx = await target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    let parent = el.parentElement;
    while (parent && !/auto|scroll/.test(getComputedStyle(parent).overflowX)) {
      parent = parent.parentElement;
    }
    const right = parent ? parent.getBoundingClientRect().right : rect.right;
    return Math.max(0, Math.min(rect.width, right - rect.left));
  });
  const visible = visiblePx / pixels.length;
  let last = EDGE - 1;
  let contrast = 0;
  for (let x = EDGE; x < Math.min(pixels.length, Math.floor(visiblePx) - 2); x++) {
    const d = distance(pixels[x] ?? [0, 0, 0], reference);
    contrast = Math.max(contrast, d);
    if (d >= VISIBLE) last = x;
    else if (x - last > 6) break; // the fill ended; ignore anything after it (text, controls)
  }
  return { fraction: Math.max(0, last - EDGE + 1) / (pixels.length - EDGE), contrast, visible };
}

const amount = async (target: Locator): Promise<number> =>
  Number((await target.getByTestId('cue-fill').getAttribute('data-amount')) ?? 'NaN');

/**
 * Watch one fade: the drawn fill must start small, be about the reported amount in the middle
 * and cover the cue at the end.
 */
async function watchFade(
  page: Page,
  target: Locator,
  idle: Locator,
  name: string,
): Promise<{ contrast: number }> {
  await expect(target.getByTestId('cue-fill')).toBeAttached({ timeout: 5000 });
  // Mid-fade: wait for the reported amount to pass 40 %, then look at the pixels.
  await expect.poll(() => amount(target), { timeout: 8000 }).toBeGreaterThan(0.4);
  const reported = await amount(target);
  const mid = await drawnFill(page, target, idle);
  await shot(page, `${name}-mid`);
  expect(reported, `${name}: the fill is still part way`).toBeLessThan(0.97);
  // The fill is drawn across the visible part of the row, so it is in proportion to that part.
  const expectedMid = reported * mid.visible;
  expect(mid.fraction, `${name}: visible width mid-fade`).toBeGreaterThan(0.15);
  expect(mid.fraction, `${name}: visible width mid-fade`).toBeLessThan(0.95);
  expect(Math.abs(mid.fraction - expectedMid), `${name}: drawn vs reported`).toBeLessThan(0.3);
  // The end: the whole cue is green.
  await expect.poll(() => amount(target), { timeout: 8000 }).toBeGreaterThanOrEqual(0.999);
  await page.waitForTimeout(250);
  const end = await drawnFill(page, target, idle);
  expect(end.fraction, `${name}: visible width at the end`).toBeGreaterThan(end.visible - 0.05);
  await shot(page, `${name}-end`);
  return { contrast: Math.min(mid.contrast, end.contrast) };
}

const rowOf = (page: Page, n: number) => page.locator(`[role="row"][data-number="${n}"]`);
const cardOf = (page: Page, n: number) => page.locator(`[role="option"][data-number="${n}"]`);

test('GO from the Playback panel and from Space fills the cue, in both layouts and themes', async ({
  page,
}) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  const { admin, lists } = await seed();
  const layout = layoutOf(
    { id: 'cuelistTabs', params: { layout: 'vertical' } },
    { id: 'playback' },
  );
  await admin.saveCurrentLayout({
    dockview: layout,
    popouts: [],
    savedAt: new Date().toISOString(),
  } as never);
  await signIn(page);
  await expect(cuelistTab(page, 'Worship Set')).toBeVisible();
  const goButton = (cuelist: number, name: string) =>
    page.locator(`[data-cuelist="${cuelist}"]`).getByRole('button', { name: `GO ${name}` });
  const release = (cuelist: number, name: string) =>
    page.locator(`[data-cuelist="${cuelist}"]`).getByRole('button', { name: `Release ${name}` });

  // ---- GO on the Playback panel, vertical, dark ----------------------------------------------
  await goButton(1, 'Worship Set').click();
  await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  const dark = await watchFade(page, rowOf(page, 1), rowOf(page, 4), 'playback-vertical-dark');

  // ---- Space is GO on the focused cuelist ------------------------------------------------------
  await rowOf(page, 1).getByRole('gridcell').first().click();
  await page.mouse.move(2, 2);
  await page.keyboard.press('Space');
  await expect(rowOf(page, 2)).toHaveAttribute('data-live', 'true');
  await watchFade(page, rowOf(page, 2), rowOf(page, 4), 'space-vertical-dark');

  // ---- The cuelist's own GO button -----------------------------------------------------------
  await page
    .getByRole('toolbar', { name: 'Cue sheet tools' })
    .getByRole('button', { name: 'GO Worship Set' })
    .click();
  await expect(rowOf(page, 3)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  await watchFade(page, rowOf(page, 3), rowOf(page, 5), 'tab-go-vertical-dark');

  // ---- A release drains it ----------------------------------------------------------------------
  await release(1, 'Worship Set').click();
  await expect(rowOf(page, 3).getByTestId('cue-fill')).toHaveAttribute('data-kind', 'out');
  await expect.poll(() => amount(rowOf(page, 3)), { timeout: 8000 }).toBeLessThan(0.6);
  await shot(page, 'release-vertical-dark');
  await expect(rowOf(page, 3).getByTestId('cue-fill')).toHaveCount(0, { timeout: 8000 });

  // ---- Light theme, vertical --------------------------------------------------------------------
  await setTheme(page, 'Light');
  await goButton(1, 'Worship Set').click();
  await expect(rowOf(page, 1)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  const light = await watchFade(page, rowOf(page, 1), rowOf(page, 5), 'playback-vertical-light');
  expect(
    light.contrast,
    'light theme: the fill is clearly different from the idle row',
  ).toBeGreaterThanOrEqual(VISIBLE);
  expect(dark.contrast).toBeGreaterThanOrEqual(VISIBLE);
  await setTheme(page, 'Dark');

  // ---- Horizontal cards -----------------------------------------------------------------------
  await page.getByRole('button', { name: 'Horizontal' }).click();
  await expect(cardOf(page, 1)).toBeVisible();
  await goButton(1, 'Worship Set').click();
  await expect(cardOf(page, 2)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  await watchFade(page, cardOf(page, 2), cardOf(page, 5), 'playback-horizontal-dark');
  await rowOf(page, 1).count();
  await setTheme(page, 'Light');
  await goButton(1, 'Worship Set').click();
  await expect(cardOf(page, 3)).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  const lightCard = await watchFade(
    page,
    cardOf(page, 3),
    cardOf(page, 5),
    'playback-horizontal-light',
  );
  expect(lightCard.contrast).toBeGreaterThanOrEqual(VISIBLE);
  await setTheme(page, 'Dark');

  // ---- GO on a different cuelist, then switch tabs ---------------------------------------------
  await goButton(2, 'Offering').click();
  await expect(cuelistTab(page, 'Offering')).toHaveAttribute('aria-selected', 'true');
  await expect(cardOf(page, 1)).toHaveAttribute('data-live', 'true');
  await watchFade(page, cardOf(page, 1), cardOf(page, 5), 'other-cuelist');
  await goButton(2, 'Offering').click();
  await cuelistTab(page, 'Worship Set').click();
  await cuelistTab(page, 'Offering').click();
  await expect(cardOf(page, 2)).toHaveAttribute('data-live', 'true');
  await expect.poll(() => amount(cardOf(page, 2))).toBeGreaterThan(0);
  expect(lists['Offering']).toBeTruthy();
});

test('GO from the Service panel and from the phone remote fills the cue too', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  const { admin } = await seed();
  await admin.saveCurrentLayout({
    dockview: layoutOf({ id: 'cuelistTabs', params: { layout: 'horizontal' } }, { id: 'service' }),
    popouts: [],
    savedAt: new Date().toISOString(),
  } as never);
  await signIn(page);
  await expect(cuelistTab(page, 'Worship Set')).toBeVisible();
  // The Service panel's cuelist is the one the workspace follows.
  await page.getByRole('button', { name: 'GO', exact: true }).click();
  const live = cardOf(page, 1);
  await expect(live).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  const idle = cardOf(page, 4);
  await watchFade(page, live, idle, 'service-horizontal');

  // The phone remote: GO there, watch the desktop.
  const phone = await browser.newContext({
    baseURL: BASE,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const remote = await phone.newPage();
  await remote.goto('/remote');
  await remote.getByLabel('Name').fill('Admin');
  for (const digit of '1234') {
    await remote.getByRole('button', { name: digit, exact: true }).click();
  }
  await remote.getByRole('button', { name: 'Sign in', exact: true }).click();
  await remote.getByRole('tab', { name: /Playback/ }).click();
  await remote.getByRole('button', { name: 'GO', exact: true }).click();
  const next = cardOf(page, 2);
  await expect(next).toHaveAttribute('data-live', 'true');
  await page.mouse.move(2, 2);
  await watchFade(page, next, idle, 'remote-horizontal');
  await phone.close();
});
