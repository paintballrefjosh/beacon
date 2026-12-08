import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { dockTab } from './dock.js';

/**
 * Cue Sheet feedback from the Windows test: double-click to edit, the Vertical / Horizontal
 * layout, the progress background while a cue fades in (GO) and out (Release), column help, and
 * the selected / running colors.
 *
 * It runs on its own server with the real engine (the shared one uses the FakeEngine, which does
 * not fade) on E2E_PORT + 8.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 8;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-cuesheet-'));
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

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/cuesheet-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

const idList = z.array(z.object({ id: z.string() }));

/** The 0..1 amount of the progress background of a row or card. */
const amount = async (target: Locator): Promise<number> =>
  Number((await target.getByTestId('cue-fill').getAttribute('data-amount')) ?? 'NaN');

/** A color token as the browser resolves it (`rgb(...)`), to compare with computed styles. */
const token = (page: Page, name: string): Promise<string> =>
  page.evaluate((property) => {
    const probe = document.createElement('div');
    probe.style.color = `var(${property})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);

const setTheme = (page: Page, theme: 'dark' | 'light'): Promise<void> =>
  page.evaluate((value) => {
    document.documentElement.dataset['theme'] = value;
  }, theme);

test('Cue Sheet: double-click edit, layouts, progress, column help and colors', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', { name: 'Sunday', venueId: venue.id })) as {
    id: string;
  };
  await client.rawCommand('show.open', { showId: show.id });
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
  await client.rawCommand('profile.add', profile);
  await client.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 2,
    name: 'Dim {n}',
    universe: 1,
    startAddress: 1,
    position: { x: 0, y: 0, z: 4 },
    spacing: { x: 2, y: 0, z: 0 },
  });
  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const list = (await client.rawCommand('cuelist.create', {
    name: 'Worship Set',
    releaseTimeSec: 4,
  })) as { id: string };
  // Cue 1 has no fade (it snaps), cue 2 fades for 4 s, the rest for 1 s. Twelve cues so the
  // horizontal strip has to scroll.
  const cueIds: string[] = [];
  for (let n = 1; n <= 12; n++) {
    const cue = (await client.rawCommand('cue.create', {
      cuelistId: list.id,
      number: String(n),
      name: n === 2 ? 'Song one' : `Cue ${n}`,
    })) as { id: string };
    cueIds.push(cue.id);
    await client.rawCommand('cue.update', {
      cueId: cue.id,
      values: Object.fromEntries(
        fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: n % 2 ? 1 : 0.5 } }]),
      ),
    });
    await client.rawCommand('cue.setTiming', {
      cueId: cue.id,
      timing: { fadeSec: n === 1 ? 0 : n === 2 ? 4 : n === 3 ? 2 : 1 },
    });
  }
  const go = () => client.rawCommand('cuelist.go', { cuelistId: list.id });

  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Cuelists/);
  const row = (n: number) => page.locator(`[role="row"][data-number="${n}"]`);
  const card = (n: number) => page.locator(`[role="option"][data-number="${n}"]`);
  await expect(row(12)).toBeVisible();

  // ---- Edit needs a double-click --------------------------------------------------------------
  await row(4).locator('[data-col="name"]').click();
  await row(4).locator('[data-col="name"]').click();
  await row(4).locator('[data-col="fade"]').click();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await row(4).locator('[data-col="name"]').dblclick();
  await expect(page.getByRole('textbox', { name: /Edit Name of cue 4/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('textbox')).toHaveCount(0);
  // Enter edits the cell that was clicked last.
  await row(4).locator('[data-col="fade"]').click();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('textbox', { name: /Edit Fade of cue 4/ })).toBeFocused();
  await page.keyboard.press('Escape');

  // ---- Colors: selected = yellow border only; running = green, lighter on hover --------------
  await row(7).locator('[data-col="number"]').click();
  await page.mouse.move(2, 2);
  const selected = row(7);
  await expect(selected).toHaveAttribute('aria-selected', 'true');
  const yellow = await token(page, '--cue-select');
  const border = (target: Locator) =>
    target.evaluate((el) => {
      const style = getComputedStyle(el, '::after');
      return `${style.borderTopStyle} ${style.borderTopWidth} ${style.borderTopColor}`;
    });
  expect(await border(selected)).toBe(`solid 2px ${yellow}`);
  expect(await selected.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    'rgba(0, 0, 0, 0)',
  );

  // ---- GO: a cue without a fade snaps to full; a fade fills the green background --------------
  await go();
  await expect(row(1)).toHaveAttribute('data-live', 'true');
  await expect.poll(() => amount(row(1))).toBe(1);
  await expect(row(1)).not.toHaveAttribute('data-fading', 'true');
  await go();
  await expect(row(2)).toHaveAttribute('data-live', 'true');
  await expect(row(2)).toHaveAttribute('data-fading', 'true');
  await expect.poll(() => amount(row(2)), { message: 'the bar starts filling' }).toBeGreaterThan(0);
  expect(await amount(row(2))).toBeLessThan(1);
  await shot(page, 'vertical-fading');
  const fillBox = async () => (await row(2).getByTestId('cue-fill').boundingBox())?.width ?? 0;
  // The fill spans the visible part of the row (the table scrolls sideways in a narrow panel).
  const rowBox = await row(2).evaluate((el) => {
    const scroller = el.closest('[role="grid"]');
    return Math.min(el.getBoundingClientRect().width, scroller?.clientWidth ?? Infinity);
  });
  const widthBefore = await fillBox();
  await expect.poll(fillBox, { timeout: 5000 }).toBeGreaterThan(widthBefore);
  expect(widthBefore).toBeLessThanOrEqual(rowBox);
  // The bar is the cue's green and reaches the far edge when the fade is over.
  expect(
    await row(2)
      .getByTestId('cue-fill')
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe(await token(page, '--ok-fill'));
  await expect.poll(() => amount(row(2)), { timeout: 10_000 }).toBe(1);
  await expect(row(2)).not.toHaveAttribute('data-fading', 'true');
  await page.waitForTimeout(300);
  expect(await fillBox()).toBeCloseTo(rowBox, 0);
  await expect(row(3)).toHaveAttribute('data-next', 'true');

  // Hovering the running cue makes it a lighter green, not grey.
  await row(2).locator('[data-col="name"]').hover();
  await page.waitForTimeout(250);
  expect(
    await row(2)
      .getByTestId('cue-fill')
      .evaluate((el) => getComputedStyle(el).backgroundColor),
  ).toBe(await token(page, '--ok-fill-hover'));
  expect(await row(2).evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
    await token(page, '--ok-fill-hover'),
  );
  await shot(page, 'vertical-hover-running');
  // ...and selected and running at once is a green row with the yellow border.
  await row(2).locator('[data-col="number"]').click();
  await page.mouse.move(2, 2);
  expect(await border(row(2))).toBe(`solid 2px ${yellow}`);
  await shot(page, 'vertical-selected-running-dark');
  await setTheme(page, 'light');
  await shot(page, 'vertical-selected-running-light');
  expect(await border(row(2))).toBe(`solid 2px ${await token(page, '--cue-select')}`);
  await setTheme(page, 'dark');

  // ---- Release: the bar drains, in a different style ----------------------------------------
  await client.rawCommand('cuelist.release', { cuelistId: list.id });
  await expect(row(2)).toHaveAttribute('data-releasing', 'true');
  await expect(row(2).getByTestId('cue-fill')).toHaveAttribute('data-kind', 'out');
  // The bar starts full and drains over the release time.
  await expect.poll(() => amount(row(2)), { timeout: 8000 }).toBeLessThan(0.9);
  await shot(page, 'vertical-releasing');
  await expect.poll(() => amount(row(2)), { timeout: 8000 }).toBeLessThan(0.5);
  await expect(row(2).getByTestId('cue-fill')).toHaveCount(0, { timeout: 10_000 });
  await expect(row(2)).not.toHaveAttribute('data-live', 'true');

  // ---- Column help -------------------------------------------------------------------------
  const header = (name: string) => page.getByRole('columnheader', { name, exact: true });
  await header('Fade').getByRole('button').hover();
  await expect(page.getByRole('tooltip')).toContainText('all the lights take to change');
  await shot(page, 'help-hover');
  await page.mouse.move(2, 2);
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await header('Fade').getByRole('button').click();
  await expect(page.getByRole('tooltip')).toContainText('fade together');
  await page.mouse.move(2, 2);
  await expect(page.getByRole('tooltip')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  await header('Trigger').getByRole('button').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('tooltip')).toContainText('Follow: by itself');
  await page.keyboard.press('Escape');
  await setTheme(page, 'light');
  await header('M').getByRole('button').hover();
  await expect(page.getByRole('tooltip')).toContainText('move in black');
  await shot(page, 'help-light');
  await setTheme(page, 'dark');
  await page.mouse.move(2, 2);

  // ---- Horizontal layout ------------------------------------------------------------------
  await page.getByRole('button', { name: 'Horizontal', exact: true }).click();
  const strip = page.getByRole('listbox', { name: 'Cues, left to right' });
  await expect(strip).toBeVisible();
  await expect(page.getByRole('grid')).toHaveCount(0);
  await expect(card(2)).toContainText('Song one');
  await expect(card(2)).toContainText('4 s');
  // The name sits on its own line below the number; there is no fade graphic.
  await expect(card(2).getByTestId('cue-shape')).toHaveCount(0);
  await card(5).click();
  await expect(card(5)).toHaveAttribute('aria-selected', 'true');
  expect(await card(5).evaluate((el) => getComputedStyle(el).borderColor)).toBe(yellow);
  await page.mouse.move(2, 2);
  await shot(page, 'horizontal-dark');
  await setTheme(page, 'light');
  await shot(page, 'horizontal-light');
  await setTheme(page, 'dark');

  // GO runs the cards; the strip scrolls to keep the running one visible.
  for (let n = 1; n <= 12; n++) {
    await go();
    await expect(card(n)).toHaveAttribute('data-live', 'true');
  }
  await expect(card(12)).toHaveAttribute('data-live', 'true');
  await expect(card(12)).toContainText('Live');
  const inView = async (target: Locator) => {
    const box = await target.boundingBox();
    const area = await strip.boundingBox();
    return Boolean(
      box && area && box.x >= area.x - 1 && box.x + box.width <= area.x + area.width + 1,
    );
  };
  await expect.poll(() => inView(card(12)), { timeout: 5000 }).toBe(true);
  // When the fade has finished, the green fill covers the whole card (not just its edge).
  const fillRatio = async (target: Locator) => {
    const fillBox = await target.getByTestId('cue-fill').boundingBox();
    const cardBox = await target.boundingBox();
    return fillBox && cardBox ? fillBox.width / cardBox.width : 0;
  };
  await expect.poll(() => fillRatio(card(12)), { timeout: 5000 }).toBeGreaterThan(0.95);
  await shot(page, 'horizontal-running');
  // The fade fills the card; a release drains it.
  await client.rawCommand('cuelist.release', { cuelistId: list.id });
  await expect(card(12)).toHaveAttribute('data-releasing', 'true');
  await expect(card(12).getByTestId('cue-fill')).toHaveAttribute('data-kind', 'out');
  await shot(page, 'horizontal-releasing');
  await expect(card(12).getByTestId('cue-fill')).toHaveCount(0, { timeout: 10_000 });
  await go();
  await expect(card(1)).toHaveAttribute('data-live', 'true');
  await go();
  await expect(card(2)).toHaveAttribute('data-fading', 'true');
  await expect.poll(() => amount(card(2))).toBeGreaterThan(0);
  await expect(card(3)).toHaveAttribute('data-next', 'true');
  // Mid-fade the visible fill is part of the card and grows towards full.
  await expect.poll(() => fillRatio(card(2)), { timeout: 5000 }).toBeGreaterThan(0.3);
  await shot(page, 'horizontal-fading');
  await expect.poll(() => fillRatio(card(2)), { timeout: 10_000 }).toBeGreaterThan(0.95);
  await shot(page, 'horizontal-faded');

  // Double-click opens the cue's Edit dialog; the Cue Editor is in the right-click menu.
  await card(6).dblclick();
  const edit = page.getByRole('dialog', { name: /^Edit cue 6/ });
  await expect(edit).toBeVisible();
  await edit.getByRole('button', { name: 'Cancel' }).click();
  await card(6).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Open in Cue Editor' }).click();
  await expect(page.getByRole('tab', { name: /^Cue Editor/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Cue 6 / })).toBeVisible();
  await dockTab(page, 'Worship Set').click();

  // The layout is remembered.
  await page.reload();
  await expect(page.getByRole('listbox', { name: 'Cues, left to right' })).toBeVisible();

  // ---- Short -----------------------------------------------------------------------------
  // Squeezing the area takes the empty space below the cards first; the toolbar keeps its full
  // height until the strip is no taller than its cards.
  const squeeze = (height: number) =>
    page.evaluate((h) => {
      const list = document.querySelector('[role="listbox"][aria-label="Cues, left to right"]');
      const root = list?.parentElement;
      const toolbar = root?.querySelector(':scope > [role="toolbar"]');
      const first = list?.querySelector('[role="option"]');
      if (!root || !list || !toolbar || !first) return null;
      root.style.height = `${h}px`;
      root.style.flex = 'none';
      return {
        toolbar: toolbar.getBoundingClientRect().height,
        strip: list.getBoundingClientRect().height,
        card: first.getBoundingClientRect().height,
        cardBottom: first.getBoundingClientRect().bottom,
        rootBottom: root.getBoundingClientRect().bottom,
      };
    }, height);
  const roomy = await squeeze(600);
  expect(roomy).not.toBeNull();
  const fullToolbar = roomy?.toolbar ?? 0;
  expect(roomy?.strip ?? 0).toBeGreaterThan((roomy?.card ?? 0) + 100); // empty space below
  let tight: Awaited<ReturnType<typeof squeeze>> = null;
  for (let height = 600; height >= 80; height -= 10) {
    const now = await squeeze(height);
    if (!now) break;
    const extra = now.strip - now.card;
    // While the strip still has empty space (more than its padding), the toolbar is whole.
    if (extra > 30) expect(now.toolbar).toBeCloseTo(fullToolbar, 0);
    tight = now;
  }
  // Squeezed hard: the strip is down to its cards, which stay whole inside the area.
  expect((tight?.strip ?? 0) - (tight?.card ?? 0)).toBeLessThanOrEqual(30);
  expect(tight?.cardBottom ?? Infinity).toBeLessThanOrEqual((tight?.rootBottom ?? 0) + 1);
  await page.evaluate(() => {
    const root = document.querySelector('[role="listbox"][aria-label="Cues, left to right"]')
      ?.parentElement as HTMLElement | null;
    root?.style.removeProperty('height');
    root?.style.removeProperty('flex');
  });

  // ---- Narrow ----------------------------------------------------------------------------
  await page.setViewportSize({ width: 420, height: 800 });
  await expect(page.getByRole('listbox', { name: 'Cues, left to right' })).toBeVisible();
  // The strip scrolls sideways inside the panel; the panel itself fits the window.
  const fit = () =>
    page.evaluate(() => {
      const list = document.querySelector('[role="listbox"][aria-label="Cues, left to right"]');
      return {
        fits: (list?.getBoundingClientRect().right ?? Infinity) <= window.innerWidth,
        scrolls: (list?.scrollWidth ?? 0) > (list?.clientWidth ?? 0),
      };
    });
  await expect.poll(fit).toEqual({ fits: true, scrolls: true });
  await shot(page, 'horizontal-narrow');
  await page.getByRole('button', { name: 'Vertical', exact: true }).click();
  await expect(page.getByRole('grid', { name: 'Cues' })).toBeVisible();
});
