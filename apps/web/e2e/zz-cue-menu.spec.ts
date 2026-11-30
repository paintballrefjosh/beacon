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
 * The cue context menu (Edit…, Copy, Cut, Paste, Paste Special, Delete, Insert before / after,
 * Duplicate), the Ctrl+C / X / V keys with undo, and drag and drop (and Alt+arrow) to reorder
 * cues in both layouts, in a real browser against the real server. Screenshots (dark and light,
 * 1366x768) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 10;
const BASE = `http://127.0.0.1:${PORT}`;

/*
 * Its own server (E2E_PORT + 10): the shared one carries the Show Lock and the Admin's saved
 * layout of the specs before it, and this spec changes both (it closes every panel, and the
 * menu is off while Show Lock is on).
 */
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-cuemenu-'));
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
  await page.screenshot({ path: `${SHOTS}/cuemenu-${name}.png` });
}

/**
 * The same screenshot in the dark and the light theme. The theme is switched on the page itself:
 * a menu or dialog that is open would be closed by a click on the menu bar.
 */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  await theme('dark');
  await shot(page, `${name}-dark`);
  await theme('light');
  await shot(page, `${name}-light`);
  await theme('dark');
}

const idList = z.array(z.object({ id: z.string() }));
const cuelistSchema = z.object({
  cues: z.array(z.object({ number: z.string(), name: z.string() })),
});

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag `source` over `target` with the real mouse, and drop it on the upper or lower half. */
async function dragOnto(
  page: Page,
  source: Locator,
  target: Locator,
  half: 'before' | 'after',
  horizontal = false,
  shotName?: string,
): Promise<void> {
  const from = await source.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error('nothing to drag');
  await page.mouse.move(from.x + 16, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + 24, from.y + from.height / 2 + 4, { steps: 3 });
  const x = horizontal ? to.x + (half === 'before' ? 12 : to.width - 12) : to.x + 24;
  const y = horizontal ? to.y + to.height / 2 : to.y + (half === 'before' ? 6 : to.height - 6);
  await page.mouse.move(x, y, { steps: 8 });
  // The browser reports a drag's last position a beat late: wiggle so the target sees it.
  await page.mouse.move(x + 1, y + 1);
  await page.mouse.move(x, y);
  await expect(target).toHaveAttribute('data-drop', half);
  if (shotName) await shots(page, shotName);
  await page.mouse.up();
}

test('Cue menu: copy, cut, paste, paste special, duplicate, insert, undo and reordering', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Menu Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Menu', venueId: venue.id })) as {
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

  const makeList = async (name: string, cues: [string, string][]): Promise<string> => {
    const list = (await admin.rawCommand('cuelist.create', { name })) as { id: string };
    for (const [number, cueName] of cues) {
      await admin.rawCommand('cue.create', { cuelistId: list.id, number, name: cueName });
    }
    return list.id;
  };
  const worship = await makeList('Worship Set', [
    ['1', 'Intro'],
    ['2', 'Song'],
    ['3', 'Prayer'],
    ['4', 'Close'],
  ]);
  const offering = await makeList('Offering', [['1', 'Plates']]);
  const tight = await makeList('Tight', [
    ['1', 'Open'],
    ['5.1', 'Near A'],
    ['5.11', 'Near B'],
    ['9', 'End'],
  ]);

  const cuesOf = async (id: string) =>
    (await admin.request('GET', `/cuelists/${id}`, { schema: cuelistSchema })).cues;
  const numbersOf = async (id: string) => (await cuesOf(id)).map((c) => c.number);

  // Cue 1 of the Worship Set: a 7 s fade, full intensity, a note.
  const first = await admin.request('GET', `/cuelists/${worship}`, {
    schema: z.object({ cues: idList }),
  });
  await admin.rawCommand('cue.update', {
    cueId: first.cues[0]?.id,
    notes: 'Lights up slowly',
    values: Object.fromEntries(fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 1 } }])),
  });
  await admin.rawCommand('cue.setTiming', { cueId: first.cues[0]?.id, timing: { fadeSec: 7 } });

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
  const order = () =>
    page
      .locator('[role="row"][data-number]')
      .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-number')));
  const menu = page.getByRole('menu', { name: 'Cue actions' });
  const choose = async (name: string | RegExp) => {
    await menu.getByRole('menuitem', { name }).click();
    await expect(menu).toHaveCount(0);
  };
  await expect(row('4')).toBeVisible();

  // ---- The menu opens on a right-click, on the cue under the pointer ----------------------------
  await row('2').locator('[data-col="name"]').click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(row('2')).toHaveAttribute('aria-selected', 'true');
  await expect(menu.getByRole('menuitem')).toHaveText([
    /^Edit…/,
    /^Open in Cue Editor/,
    /^Copy/,
    /^Cut/,
    /^Paste\s*Ctrl\+V/,
    /^Paste Special/,
    /^Delete/,
    /^Insert cue before/,
    /^Insert cue after/,
    /^Duplicate cue/,
  ]);
  await expect(menu.getByRole('menuitem', { name: /^Paste\s*Ctrl\+V/ })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await shots(page, 'menu');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // ---- Copy, then Paste after another cue: a new cue between its neighbours, one undo step -----
  await row('1').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Copy/);
  await row('3').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Paste\s*Ctrl\+V/);
  await expect(row('3.5')).toBeVisible();
  await expect(row('3.5').locator('[data-col="name"]')).toHaveText('Intro');
  await expect(row('3.5').locator('[data-col="fade"]')).toContainText('7');
  expect(await numbersOf(worship)).toEqual(['1', '2', '3', '3.5', '4']);
  // The new cue carries the values and the note (it is a real copy, saved on the server).
  await expect(row('3.5').locator('[data-col="notes"]')).toHaveText('Lights up slowly');
  await page.keyboard.press('Control+z');
  await expect(row('3.5')).toHaveCount(0);
  expect(await numbersOf(worship)).toEqual(['1', '2', '3', '4']);
  await page.keyboard.press('Control+Shift+z');
  await expect(row('3.5')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(row('3.5')).toHaveCount(0);

  // ---- Keyboard: Ctrl+C then Ctrl+V pastes after the selected cue -------------------------------
  await row('2').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+c');
  await row('4').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+v');
  await expect(row('5')).toBeVisible();
  await expect(row('5').locator('[data-col="name"]')).toHaveText('Song');
  await page.keyboard.press('Control+z');
  await expect(row('5')).toHaveCount(0);

  // ---- Cut removes the cue at once; the paste in another cuelist brings it back ---------------
  await row('4').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Cut/);
  await expect(row('4')).toHaveCount(0);
  await cuelistTab(page, 'Offering').click();
  await expect(row('1').locator('[data-col="name"]')).toHaveText('Plates');
  await row('1').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+v');
  await expect(page.locator('[role="row"][data-number]')).toHaveCount(2);
  expect(await numbersOf(offering)).toEqual(['1', '2']);
  expect((await cuesOf(offering)).map((c) => c.name)).toEqual(['Plates', 'Close']);
  // Undo the paste, then go back to undo the cut: nothing is lost.
  await page.keyboard.press('Control+z');
  await expect(page.locator('[role="row"][data-number]')).toHaveCount(1);
  await cuelistTab(page, 'Worship Set').click();
  await row('1').locator('[data-col="number"]').click();
  await page.keyboard.press('Control+z');
  await expect(row('4')).toBeVisible();
  expect(await numbersOf(worship)).toEqual(['1', '2', '3', '4']);

  // ---- Paste Special: only the fade time of cue 1 onto cue 3 ----------------------------------
  await row('1').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Copy/);
  await row('3').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Paste Special/);
  const dialog = page.getByRole('dialog', { name: 'Paste Special' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('checkbox')).toHaveCount(11);
  await shots(page, 'paste-special');
  await dialog.getByRole('button', { name: 'Select none' }).click();
  await expect(dialog.getByRole('button', { name: 'Paste', exact: true })).toBeDisabled();
  await dialog.getByRole('checkbox', { name: 'Fade time' }).check();
  await dialog.getByRole('button', { name: 'Paste', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row('3').locator('[data-col="fade"]')).toContainText('7');
  // Nothing else of cue 3 changed.
  await expect(row('3').locator('[data-col="name"]')).toHaveText('Prayer');
  await expect(row('3').locator('[data-col="notes"]')).toHaveText('');
  await page.keyboard.press('Control+z');
  await expect(row('3').locator('[data-col="fade"]')).not.toContainText('7');

  // ---- Duplicate, Insert before / after ---------------------------------------------------------
  await row('2').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Duplicate cue/);
  await expect(row('2.5')).toBeVisible();
  await expect(row('2.5').locator('[data-col="name"]')).toHaveText('Song');
  await row('1').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Insert cue before/);
  await expect(row('0.5')).toBeVisible();
  await row('4').locator('[data-col="name"]').click({ button: 'right' });
  await choose(/^Insert cue after/);
  await expect(row('5')).toBeVisible();
  expect(await numbersOf(worship)).toEqual(['0.5', '1', '2', '2.5', '3', '4', '5']);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
  await expect.poll(() => numbersOf(worship)).toEqual(['1', '2', '3', '4']);
  // The table follows the server a moment later: drag only once it shows the four cues.
  await expect.poll(() => order()).toEqual(['1', '2', '3', '4']);

  // ---- Drag and drop reorders and renumbers between the new neighbours -------------------------
  await dragOnto(page, row('1'), row('3'), 'after', false, 'dragging');
  await expect(row('3.5')).toBeVisible();
  expect(await order()).toEqual(['2', '3', '3.5', '4']);
  expect((await cuesOf(worship)).map((c) => c.name)).toEqual(['Song', 'Prayer', 'Intro', 'Close']);
  await page.keyboard.press('Control+z');
  await expect.poll(() => order()).toEqual(['1', '2', '3', '4']);

  // ---- Alt+Down and Alt+Up move the selected cue one place -------------------------------------
  await row('2').locator('[data-col="number"]').click();
  await page.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => order()).toEqual(['1', '3', '3.5', '4']);
  expect((await cuesOf(worship)).map((c) => c.name)).toEqual(['Intro', 'Prayer', 'Song', 'Close']);
  await page.keyboard.press('Alt+ArrowUp');
  // Back before Prayer: 1 and 3 have room for a whole number, so Song is cue 2 again.
  await expect(row('3.5')).toHaveCount(0);
  expect((await cuesOf(worship)).map((c) => c.name)).toEqual(['Intro', 'Song', 'Prayer', 'Close']);
  await page.keyboard.press('Control+z');
  await expect(row('3.5')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(row('3.5')).toHaveCount(0);
  expect(await numbersOf(worship)).toEqual(['1', '2', '3', '4']);

  // ---- The same in the horizontal layout --------------------------------------------------------
  await page.getByRole('button', { name: 'Horizontal' }).click();
  await expect(page.getByRole('listbox', { name: 'Cues, left to right' })).toBeVisible();
  await card('2').click({ button: 'right' });
  await expect(menu).toBeVisible();
  await shots(page, 'menu-horizontal');
  await choose(/^Duplicate cue/);
  await expect(card('2.5')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(card('2.5')).toHaveCount(0);
  await dragOnto(page, card('4'), card('1'), 'after', true, 'dragging-horizontal');
  await expect(card('1.5')).toBeVisible();
  expect((await cuesOf(worship)).map((c) => c.name)).toEqual(['Intro', 'Close', 'Song', 'Prayer']);
  await page.keyboard.press('Control+z');
  await expect(card('1.5')).toHaveCount(0);
  await card('3').click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect.poll(async () => numbersOf(worship)).toEqual(['1', '1.5', '2', '4']);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => numbersOf(worship)).toEqual(['1', '2', '3', '4']);
  await page.getByRole('button', { name: 'Vertical' }).click();

  // ---- No room between the neighbours: it asks, explains, then renumbers and moves ----------------
  await cuelistTab(page, 'Tight').click();
  await expect(row('9')).toBeVisible();
  await dragOnto(page, row('9'), row('5.1'), 'after');
  const question = page.getByRole('dialog', { name: 'No room between these cues' });
  await expect(question).toBeVisible();
  await expect(question).toContainText('Renumber the cuelist');
  await shots(page, 'no-room');
  await question.getByRole('button', { name: 'Cancel' }).click();
  expect(await numbersOf(tight)).toEqual(['1', '5.1', '5.11', '9']);
  await dragOnto(page, row('9'), row('5.1'), 'after');
  await question.getByRole('button', { name: 'Renumber and move' }).click();
  await expect(question).toHaveCount(0);
  await expect
    .poll(async () => (await cuesOf(tight)).map((c) => c.name))
    .toEqual(['Open', 'Near A', 'End', 'Near B']);
  expect(await numbersOf(tight)).toEqual(['1', '2', '2.5', '3']);

  // ---- Show Lock keeps the programming as it is: the menu only copies, and nothing drags ------
  await admin.rawCommand('show.lock', {});
  await expect(page.getByRole('button', { name: 'Show locked' })).toBeVisible();
  await expect(row('1')).toHaveAttribute('draggable', 'false');
  await row('1').locator('[data-col="name"]').click({ button: 'right' });
  await expect(menu.getByRole('menuitem', { name: /^Copy/ })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  // Edit… stays: it opens the cue read only.
  await expect(menu.getByRole('menuitem', { name: /^Edit…/ })).not.toHaveAttribute(
    'aria-disabled',
    'true',
  );
  for (const name of [/^Cut/, /^Delete/, /^Insert cue before/, /^Duplicate cue/]) {
    await expect(menu.getByRole('menuitem', { name })).toHaveAttribute('aria-disabled', 'true');
  }
  await page.keyboard.press('Escape');
  await admin.rawCommand('show.unlock', {});
  await expect(row('1')).toHaveAttribute('draggable', 'true');
});
