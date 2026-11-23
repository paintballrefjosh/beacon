import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { setTheme as pickTheme } from './menu.js';

/**
 * Workspace and Patch feedback from the first Windows test: layout undo/redo, the Add panel menu
 * fitting a 768 px screen, the Beacon logo, what the Patch "yellow pill" was (an inline editor
 * squashed to a few pixels) and how a patch is edited, and the universe map.
 *
 * Runs on its own server (FakeEngine) on E2E_PORT + 8. The tests share one show and run in order.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 8;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-ux-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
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

test.use({ baseURL: BASE });
test.describe.configure({ mode: 'serial' });

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m10-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 40 && (await close.count()) > 0; i++) await close.first().click();
}

/** Layout changes become one undo step once they have been still for a moment. */
const settle = (page: Page) => page.waitForTimeout(600);

async function setTheme(page: Page, theme: 'Dark' | 'Light'): Promise<void> {
  await pickTheme(page, theme);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme.toLowerCase());
}

/** A show with a venue and a small rig (see the comments in the body). */
async function seedRig(): Promise<void> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'UX Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const uid = () => crypto.randomUUID();
  const mode = (name: string, attributes: string[]) => ({
    id: uid(),
    name,
    footprint: attributes.length,
    channels: attributes.map((attribute, offset) => ({ offset, attribute })),
  });
  const profile = (model: string, modes: ReturnType<typeof mode>[]) => ({
    id: uid(),
    manufacturer: 'Acme',
    model,
    shortName: model,
    source: 'user',
    modes,
  });
  const par = profile('LED Par', [
    mode('Standard', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']),
    mode('Extended', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B', 'Strobe', 'Macro']),
  ]);
  const wash = profile('Wash', [mode('Basic', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G'])]);
  for (const p of [par, wash]) await client.rawCommand('profile.add', p);
  const add = (p: typeof par, extra: Record<string, unknown>) =>
    client.rawCommand('fixture.add', { profileId: p.id, modeId: p.modes[0]?.id, ...extra });
  // Four pars on 1.001, 1.005, 1.009, 1.013 (numbers 1-4).
  await add(par, { count: 4, name: 'Par {n}', universe: 1, startAddress: 1 });
  // Two washes on universe 2 (numbers 5-6).
  await add(wash, { count: 2, name: 'Wash {n}', universe: 2, startAddress: 20 });
  // One wash double-patched over Par 1 and Par 2 on purpose (number 7): a conflict to see.
  await add(wash, {
    count: 1,
    name: 'Spare {n}',
    universe: 1,
    startAddress: 3,
    allowOverlap: true,
  });
  // One that is not patched yet (number 8).
  await add(wash, { count: 1, name: 'Loose {n}' });
}

test('the Add panel menu fits a 768 and a 900 px screen', async ({ page }) => {
  await signIn(page, 'Admin', '1234');
  for (const size of [
    { width: 1366, height: 768 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(size);
    await page.getByRole('button', { name: 'Add panel' }).click();
    const menu = page.getByTestId('add-panel-menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    // The whole menu is on screen: nothing hangs below the taskbar.
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(size.height);
    // It is longer than the screen, so it scrolls instead.
    const scroll = await menu.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      overflowY: getComputedStyle(el).overflowY,
    }));
    expect(scroll.scrollHeight).toBeGreaterThan(scroll.clientHeight);
    expect(scroll.overflowY).toBe('auto');
    await shot(page, `menu-${size.width}x${size.height}-top`);

    // The last entry can be reached and, once there, is fully visible inside the menu.
    const last = menu.getByRole('menuitem').last();
    await last.scrollIntoViewIfNeeded();
    const item = (await last.boundingBox())!;
    expect(item.y + item.height).toBeLessThanOrEqual(size.height);
    expect(item.y + item.height).toBeLessThanOrEqual(box.y + box.height + 1);
    await shot(page, `menu-${size.width}x${size.height}-bottom`);

    // Keyboard: End jumps to the last entry and scrolls it into view.
    await page.keyboard.press('Home');
    await page.keyboard.press('End');
    await expect(last).toBeFocused();
    const afterEnd = (await last.boundingBox())!;
    expect(afterEnd.y + afterEnd.height).toBeLessThanOrEqual(size.height);
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }

  // The entries are grouped under headings.
  await page.getByRole('button', { name: 'Add panel' }).click();
  const groups = page.getByTestId('add-panel-menu').getByRole('group');
  await expect(groups.first()).toBeVisible();
  expect(await groups.count()).toBeGreaterThanOrEqual(4);
  await page.keyboard.press('Escape');

  // Light theme: same fit, readable headings.
  await setTheme(page, 'Light');
  await page.getByRole('button', { name: 'Add panel' }).click();
  await expect(page.getByTestId('add-panel-menu')).toBeVisible();
  await shot(page, 'menu-light');
  await page.keyboard.press('Escape');
});

test('the Beacon lighthouse sits left of the name, and is the favicon', async ({
  page,
  request,
}) => {
  await signIn(page, 'Admin', '1234');
  const logo = page.getByTestId('beacon-logo');
  await expect(logo).toBeVisible();
  const brand = page.getByTestId('brand-name');
  const logoBox = (await logo.boundingBox())!;
  const nameBox = (await brand.boundingBox())!;
  expect(logoBox.x + logoBox.width).toBeLessThanOrEqual(nameBox.x + 1);
  expect(logoBox.width).toBeGreaterThanOrEqual(20);
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/m10-topbar-dark.png`,
      clip: { x: 0, y: 0, width: 700, height: 56 },
    });
  }

  // Favicon and PWA icons are the lighthouse too, and are served.
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/favicon.svg',
  );
  const svg = await request.get('/favicon.svg');
  expect(svg.ok()).toBe(true);
  expect(await svg.text()).toContain('polygon');
  for (const icon of ['/icon-192.png', '/icon-512.png']) {
    const response = await request.get(icon);
    expect(response.ok()).toBe(true);
    expect(response.headers()['content-type']).toContain('image/png');
  }
  const manifest = (await (await request.get('/remote.webmanifest')).json()) as {
    icons: { src: string }[];
  };
  expect(manifest.icons.map((i) => i.src)).toEqual(
    expect.arrayContaining(['/favicon.svg', '/icon-192.png', '/icon-512.png']),
  );

  // In the light theme the logo is still drawn (theme colors, no dark tile) and still readable.
  await setTheme(page, 'Light');
  await expect(logo).toBeVisible();
  if (SHOTS) {
    await page.screenshot({
      path: `${SHOTS}/m10-topbar-light.png`,
      clip: { x: 0, y: 0, width: 700, height: 56 },
    });
  }
});

test('layout undo and redo: buttons, keys, one step per resize drag', async ({ page }) => {
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  const undo = page.getByTestId('layout-undo');
  const redo = page.getByTestId('layout-redo');
  const tab = (name: string) => page.getByRole('tab', { name });

  // Add two panels; each is a step.
  await settle(page);
  await addPanel(page, /^Patch/);
  await settle(page);
  await addPanel(page, /^Shows/);
  await settle(page);
  await expect(tab('Shows')).toBeVisible();
  await expect(undo).toBeEnabled();
  await expect(redo).toBeDisabled();

  await undo.click();
  await expect(tab('Shows')).toHaveCount(0);
  await expect(tab('Patch')).toBeVisible();
  await expect(redo).toBeEnabled();
  await redo.click();
  await expect(tab('Shows')).toBeVisible();
  await settle(page);

  // Keys: Ctrl+Alt+Z undoes, Ctrl+Alt+Shift+Z redoes; plain Ctrl+Z is left to the show data.
  await page.locator('main').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+z');
  await expect(tab('Shows')).toBeVisible();
  await page.keyboard.press('Control+Alt+z');
  await expect(tab('Shows')).toHaveCount(0);
  await page.keyboard.press('Control+Alt+Shift+z');
  await expect(tab('Shows')).toBeVisible();
  await settle(page);

  // Split Shows to the right of Patch by dragging its tab, then drag the divider: undo takes back
  // the whole drag in one step, and the step before that is the split.
  const from = (await tab('Shows').boundingBox())!;
  const target = (await page.locator('.dv-groupview').first().boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(target.x + target.width - 30, target.y + target.height / 2, { steps: 12 });
  await page.mouse.up();
  const panelWidth = async () => {
    const box = await page.locator('.dv-groupview').first().boundingBox();
    return box ? Math.round(box.width) : -1; // -1: the group is being rebuilt
  };
  await expect.poll(async () => page.locator('.dv-groupview').count()).toBe(2);
  const split = await panelWidth();
  await expect(undo).toBeEnabled();
  await page.waitForTimeout(600); // let the split settle as its own step

  const sash = (await page.locator('.dv-sash').first().boundingBox())!;
  await page.mouse.move(sash.x + sash.width / 2, sash.y + sash.height / 2);
  await page.mouse.down();
  await page.mouse.move(sash.x - 200, sash.y + sash.height / 2, { steps: 25 });
  await page.mouse.up();
  const dragged = await panelWidth();
  expect(Math.abs(dragged - split)).toBeGreaterThan(100);
  await shot(page, 'layout-resized');

  await undo.click();
  await expect.poll(panelWidth).toBeGreaterThanOrEqual(split - 3);
  expect(await panelWidth()).toBeLessThanOrEqual(split + 3);
  expect(await page.locator('.dv-groupview').count()).toBe(2);
  await undo.click();
  await expect.poll(async () => page.locator('.dv-groupview').count()).toBe(1);

  // Redo goes forward again, step by step.
  await redo.click();
  await expect.poll(async () => page.locator('.dv-groupview').count()).toBe(2);
});

test('layout undo and redo are off where the layout is locked', async ({ page }) => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const sarah = (await admin.listUsers()).find((u) => u.name === 'Sarah')!.id;
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByTestId('layout-undo')).toBeVisible();
  await shot(page, 'operator-topbar');

  await admin.rawCommand('user.update', { userId: sarah, layoutLocked: true });
  await expect(page.getByRole('button', { name: 'Add panel' })).toHaveCount(0);
  await expect(page.getByTestId('layout-undo')).toHaveCount(0);
  await expect(page.getByTestId('layout-redo')).toHaveCount(0);
  // The keys do nothing either.
  const tabs = await page.getByRole('tab').count();
  await page.keyboard.press('Control+Alt+z');
  expect(await page.getByRole('tab').count()).toBe(tabs);

  await admin.rawCommand('user.update', { userId: sarah, layoutLocked: false });
  await expect(page.getByTestId('layout-undo')).toBeVisible();
});

test('patch: what the yellow pill was, and how to edit a patch', async ({ page }) => {
  await seedRig();
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  const grid = page.getByRole('grid', { name: 'Fixtures' });
  const rowN = (n: number) => grid.locator(`[role="row"][data-number="${n}"]`);
  await expect(rowN(2)).toBeVisible();

  // Double-click the name: a normal text box, as tall as the row allows, with the text visible.
  const par2 = rowN(2);
  await par2.getByRole('gridcell').nth(1).dblclick();
  const editor = page.getByRole('textbox', { name: /Edit Name of Par 2/ });
  await expect(editor).toBeVisible();
  await expect(editor).toBeFocused();
  const editorBox = (await editor.boundingBox())!;
  // The bug: this was ~8 px tall (a thin amber capsule with the text cut off).
  expect(editorBox.height).toBeGreaterThanOrEqual(26);
  expect(editorBox.width).toBeGreaterThanOrEqual(80);
  await expect(editor).toHaveValue('Par 2');
  await shot(page, 'patch-editor-dark');

  // The address and the number open the same kind of editor.
  await page.keyboard.press('Escape');
  await par2.getByRole('gridcell').nth(3).dblclick();
  const addressEditor = page.getByRole('textbox', { name: /Edit Address/ });
  expect((await addressEditor.boundingBox())!.height).toBeGreaterThanOrEqual(26);
  await page.keyboard.press('Escape');
  await par2.getByRole('gridcell').nth(0).dblclick();
  expect(
    (await page.getByRole('textbox', { name: /Edit No\. of/ }).boundingBox())!.height,
  ).toBeGreaterThanOrEqual(26);
  await page.keyboard.press('Escape');

  // The cells that cannot be typed into do nothing when double-clicked (no editor opens).
  await par2.getByRole('gridcell').nth(4).dblclick();
  await par2.getByRole('gridcell').nth(5).dblclick();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  // Editable cells say so.
  await expect(par2.getByRole('gridcell').nth(1)).toHaveAttribute('title', 'Double-click to edit');

  // Rename in place.
  await par2.getByRole('gridcell').nth(1).dblclick();
  await page.getByRole('textbox', { name: /Edit Name/ }).fill('Front Left');
  await page.keyboard.press('Enter');
  await expect(rowN(2)).toBeVisible();

  // The Edit button of the row opens the full editor: change the mode, move the address.
  const front = rowN(2);
  await front.getByRole('button', { name: /Edit fixture 2 Front Left/ }).click();
  const dialog = page.getByRole('dialog', { name: /Edit fixture 2 Front Left/ });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Name')).toHaveValue('Front Left');
  await dialog.getByLabel('Mode').selectOption({ label: 'Extended (6 channels)' });
  await dialog.getByLabel('Start address').fill('40');
  await expect(dialog.getByText(/Will use 1\.040–1\.045/)).toBeVisible();
  await shot(page, 'patch-edit-dialog');
  await dialog.getByRole('button', { name: 'Save changes' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(front.getByRole('gridcell').nth(3)).toContainText('1.040');
  await expect(front.getByRole('gridcell').nth(4)).toHaveText('6');

  // The toolbar's Edit works on the selected fixture, and says what it needs.
  const toolbarEdit = page.getByTestId('patch-edit');
  await rowN(3).click();
  await expect(toolbarEdit).toBeEnabled();
  await toolbarEdit.click();
  await expect(page.getByRole('dialog', { name: /Edit fixture 3 Par 3/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Light theme: the editor is as clear.
  await setTheme(page, 'Light');
  await front.getByRole('gridcell').nth(1).dblclick();
  await expect(page.getByRole('textbox', { name: /Edit Name/ })).toBeVisible();
  await shot(page, 'patch-editor-light');
  await page.keyboard.press('Escape');
  await setTheme(page, 'Dark');
});

test('patch: the universe grid', async ({ page }) => {
  await signIn(page, 'Admin', '1234');
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  // The grid is the default view.
  const toggle = page.getByTestId('patch-view-toggle');
  await expect(toggle.getByRole('button', { name: 'Grid' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const map = page.getByTestId('patch-grid');
  await expect(map).toBeVisible();

  // One tab per universe in use; the first is open. Universe 1 has an overlap (Spare 7 sits on
  // Par 1; the previous test moved Par 2 away to 1.040).
  const tabs = map.getByRole('tab');
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  await expect(map.getByRole('tabpanel')).toHaveAccessibleName('Universe 1 patch grid');
  // A selection kept from the previous test replaces the summary with the selection bar: clear it.
  const clear = map.getByTestId('patch-selection-bar').getByRole('button', { name: 'Clear' });
  if (await clear.isVisible()) await clear.click();
  await expect(page.getByTestId('patch-universe-summary')).toContainText('1 overlapping range');
  await expect(map.getByRole('list', { name: 'Overlapping addresses' })).toContainText(
    '1.003–1.004 is used by 1 Par 1, 7 Spare 7',
  );
  await expect(map.locator('[data-conflict="true"]').first()).toBeVisible();
  // 512 addresses, every one a cell.
  expect(await map.locator('[data-address]').count()).toBe(512);
  // One fixture is not patched: it is listed under the tabs.
  await expect(page.getByTestId('patch-unpatched-chip')).toHaveText('Not patched (1)');

  // The first cell of a fixture carries its name and a tooltip with the address range.
  const par1 = map.getByRole('button', { name: /^1 Par 1/ });
  await expect(par1).toBeVisible();
  await expect(par1).toContainText('Par 1');
  await expect(par1).toHaveAttribute('title', /1\.001–1\.004 \(4 channels\)/);
  // Only the shared addresses (3 and 4) are marked, not the whole fixture.
  await expect(map.locator('[data-address="3"]')).toHaveAttribute('data-conflict', 'true');
  await expect(map.locator('[data-address="1"]')).not.toHaveAttribute('data-conflict', 'true');
  const par4 = map.getByRole('button', { name: /^4 Par 4/ });
  expect(await par4.getAttribute('data-conflict')).toBeNull();
  await shot(page, 'universe-grid-dark');

  // Hovering any cell of a fixture outlines all of its cells.
  await map.locator('[data-address="15"]').hover();
  await expect(map.locator('[data-address="13"]')).toHaveAttribute('data-hover', 'true');
  await expect(map.locator('[data-address="16"]')).toHaveAttribute('data-hover', 'true');
  await expect(map.locator('[data-address="9"]')).not.toHaveAttribute('data-hover', 'true');

  // Click selects the fixture, and the selection is shared with the list.
  await map.locator('[data-address="15"]').click();
  await expect(par4).toHaveAttribute('aria-pressed', 'true');
  await expect(map.getByTestId('patch-selection-bar')).toContainText('1 fixture selected');
  await toggle.getByRole('button', { name: 'List' }).click();
  await expect(page.locator('[role="row"][data-number="4"]')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await toggle.getByRole('button', { name: 'Grid' }).click();
  await expect(par4).toHaveAttribute('aria-pressed', 'true');

  // Double-click opens the edit dialog; Enter on a focused fixture does too.
  await par4.dblclick();
  await expect(page.getByRole('dialog', { name: /Edit fixture 4 Par 4/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await par4.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: /Edit fixture 4 Par 4/ })).toBeVisible();
  await page.keyboard.press('Escape');

  // Arrow keys move between fixtures.
  await par1.focus();
  await page.keyboard.press('ArrowRight');
  await expect(map.locator('[data-anchor]:focus')).toHaveCount(1);

  // The second universe, by keyboard, has the two washes and no overlap.
  await tabs.first().focus();
  await page.keyboard.press('ArrowRight');
  await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
  await expect(map.getByRole('button', { name: /^5 Wash 5/ })).toBeVisible();
  await expect(map.locator('[data-conflict="true"]')).toHaveCount(0);
  if (await clear.isVisible()) await clear.click();
  await expect(page.getByTestId('patch-universe-summary')).not.toContainText('overlapping');
  // A universe nobody uses can be shown with the plus tab, and is all free.
  await map.getByRole('button', { name: 'Show another universe' }).click();
  await map.getByLabel('Universe number').fill('9');
  await map.getByLabel('Universe number').press('Enter');
  await expect(map.getByRole('status')).toContainText('All 512 addresses are free');
  await tabs.first().click();

  // Drag Par 4 (13-16) to 1.101: grab it on its first address, drop on address 101.
  await par4.click();
  const cell = async (address: number) =>
    (await map.locator(`[data-address="${address}"]`).boundingBox())!;
  const block = await cell(13);
  const drop = await cell(101);
  await page.mouse.move(block.x + block.width / 2, block.y + block.height / 2);
  await page.mouse.down();
  await page.mouse.move(drop.x + drop.width / 2, drop.y + drop.height / 2, { steps: 15 });
  await expect(map.locator('[data-address="101"]')).toHaveAttribute('data-ghost', 'true');
  await shot(page, 'universe-grid-drag');
  await page.mouse.up();
  await expect(par4).toHaveAttribute('title', /1\.101–1\.104/);

  // Dragging onto another fixture is refused with the reason, and nothing moves.
  const moved = await cell(101);
  const onFrontLeft = await cell(40);
  await page.mouse.move(moved.x + moved.width / 2, moved.y + moved.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    onFrontLeft.x + onFrontLeft.width / 2,
    onFrontLeft.y + onFrontLeft.height / 2,
    { steps: 15 },
  );
  await page.mouse.up();
  await expect(map.getByRole('alert')).toContainText(/overlap/i);
  await expect(par4).toHaveAttribute('title', /1\.101–1\.104/);

  // Light theme.
  await setTheme(page, 'Light');
  await shot(page, 'universe-grid-light');
  await setTheme(page, 'Dark');

  // Narrow: a phone-sized window scrolls the grid sideways and nothing runs off the page.
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(map).toBeVisible();
  // The dock re-lays itself out after the resize, so wait for it before measuring.
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    )
    .toBeLessThanOrEqual(0);
  const narrow = await map.getByRole('tabpanel').evaluate((el) => {
    const scroller = el.parentElement!;
    return {
      scrolls: scroller.scrollWidth > scroller.clientWidth,
      right: scroller.getBoundingClientRect().right,
    };
  });
  expect(narrow.scrolls).toBe(true);
  expect(narrow.right).toBeLessThanOrEqual(390);
  await shot(page, 'universe-grid-narrow');
  await page.setViewportSize({ width: 1440, height: 860 });
});

test('patch: an operator sees a read-only patch, with the reason', async ({ page }) => {
  await signIn(page, 'Sarah', '2468');
  await addPanel(page, /^Patch/);
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  const grid = page.getByRole('grid', { name: 'Fixtures' });
  const par1 = grid.locator('[role="row"][data-number="1"]');
  await expect(par1).toBeVisible();

  // No Edit buttons, no editing toolbar, and the cells explain themselves.
  await expect(page.getByRole('button', { name: /^Edit fixture/ })).toHaveCount(0);
  await expect(page.getByTestId('patch-edit')).toHaveCount(0);
  const name = par1.getByRole('gridcell').nth(1);
  await expect(name).toHaveAttribute('title', 'Only an administrator can edit the patch');
  await expect(name).toHaveAttribute('aria-readonly', 'true');
  await expect(page.getByText(/Read only: only an administrator can edit the patch/)).toBeVisible();
  await name.dblclick();
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await shot(page, 'patch-readonly');

  // The grid is there too; double-click and dragging do nothing for them.
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'Grid' }).click();
  const block = page.getByRole('button', { name: /^1 Par 1/ });
  await block.dblclick();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(/Only an administrator can change the patch/)).toBeVisible();
  await shot(page, 'universe-grid-readonly');
});
