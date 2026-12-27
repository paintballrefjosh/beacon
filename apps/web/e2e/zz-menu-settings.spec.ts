import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  closeSettings,
  openSettings,
  pickMenuItem,
  sectionTitle,
  settingsWindow,
  setTheme,
} from './menu.js';

/**
 * The menu bar (Setup, Admin, View, Help) and the Settings window: the screens that used to be
 * dockable panels (Output Settings, Users, Role permissions, API tokens, Audit log, Settings,
 * Control surfaces, ProPresenter triggers, Integrations) open from the menu bar in a modal window.
 *
 * Runs on its own server (FakeEngine) on E2E_PORT + 8. Screenshots go to E2E_SHOTS when it is set,
 * in the dark and light themes at 1366x768 and at a phone width.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 8;
const BASE = `http://127.0.0.1:${PORT}`;
const DESKTOP = { width: 1366, height: 768 };
const PHONE = { width: 390, height: 844 };

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-menu-'));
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
  await server.services.auth.createUser({
    name: 'Pat',
    role: 'programmer',
    credential: pin('1357'),
  });
  await server.services.auth.createUser({
    name: 'Locked',
    role: 'programmer',
    credential: pin('9753'),
    layoutLocked: true,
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
  await page.screenshot({ path: `${SHOTS}/menu-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('menubar')).toBeVisible();
}

async function forgetLayouts(name: string, pin: string): Promise<void> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name, pin });
  for (const mine of await client.listLayouts()) {
    if (mine.scope === 'user') await client.deleteLayout(mine.id);
  }
}

const menuTitle = (page: Page, name: string) =>
  page.getByRole('menubar').getByRole('menuitem', { name, exact: true });

test('the menu bar offers Setup, Admin, View and Help to an Admin', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  const bar = page.getByRole('menubar', { name: 'Main menu' });
  await expect(bar.getByRole('menuitem')).toHaveText(['File', 'Setup', 'Admin', 'View', 'Help']);

  await menuTitle(page, 'Setup').click();
  await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText([
    'Output Settings',
    'Art-Net Devices',
    'Control surfaces',
    'ProPresenter triggers',
    'Network MIDI',
    'Integrations',
    'General settings',
    'Backups',
  ]);
  await shot(page, 'menu-setup-dark');
  // Hovering another title switches menus while one is open, as in a desktop app.
  await menuTitle(page, 'Admin').hover();
  await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText([
    'Users',
    'Role permissions',
    'API tokens',
    'Limits',
    'Compliance',
    'Audit log',
  ]);
  await menuTitle(page, 'Help').hover();
  await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText([
    'Setup guide…',
    'Keyboard shortcuts…',
    'API documentation',
    'About Beacon',
  ]);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(menuTitle(page, 'Help')).toBeFocused();
});

test('keyboard: arrows move between menus and items, Enter opens a section, Escape returns', async ({
  page,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await menuTitle(page, 'Setup').focus();
  await page.keyboard.press('ArrowRight');
  await expect(menuTitle(page, 'Admin')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Users' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Role permissions' })).toBeFocused();
  // Left and Right step to the neighbouring menu while one is open.
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('menuitem', { name: 'Output Settings' })).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('menuitem', { name: 'Users' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Role permissions' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'API tokens' })).toBeFocused();
  await page.keyboard.press('Enter');

  const win = settingsWindow(page);
  await expect(win).toBeVisible();
  await expect(sectionTitle(page)).toHaveText('API tokens');
  await page.keyboard.press('Escape');
  await expect(win).toHaveCount(0);
  // Focus goes back to the menu the window was opened from.
  await expect(menuTitle(page, 'Admin')).toBeFocused();
});

test('the Settings window: open at a section, switch, unsaved guard, close', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  const win = await openSettings(page, 'Setup', 'Output Settings');
  await expect(sectionTitle(page)).toHaveText('Output Settings');
  const nav = win.getByRole('navigation', { name: 'Settings sections' });
  await expect(nav.getByRole('button', { name: 'Output Settings' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(nav.getByRole('group')).toHaveCount(2);
  // The window fits the screen and is centred.
  const box = (await win.boundingBox())!;
  expect(box.x).toBeGreaterThan(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(DESKTOP.width);
  expect(box.y + box.height).toBeLessThanOrEqual(DESKTOP.height);
  expect(box.width).toBeGreaterThan(DESKTOP.width * 0.8);
  await shot(page, 'settings-dark-1366');

  // Edit without applying, then try to switch section: asked first.
  await win.getByLabel('Frame rate (Hz)').fill('30');
  await expect(win.getByText('Unsaved changes')).toBeVisible();
  await nav.getByRole('button', { name: 'Users' }).click();
  const guard = page.getByRole('dialog', { name: 'Discard unsaved changes?' });
  await expect(guard).toBeVisible();
  await shot(page, 'settings-unsaved-dark-1366');
  await guard.getByRole('button', { name: 'Cancel' }).click();
  await expect(sectionTitle(page)).toHaveText('Output Settings');
  await expect(win.getByLabel('Frame rate (Hz)')).toHaveValue('30');

  await nav.getByRole('button', { name: 'Users' }).click();
  await guard.getByRole('button', { name: 'Discard changes' }).click();
  await expect(sectionTitle(page)).toHaveText('Users');
  await expect(win.getByTestId('user-row-Sarah')).toBeVisible();

  // A dialog a section opens stacks above the window and closes on its own with Escape.
  await win.getByRole('button', { name: 'New user' }).click();
  const newUser = page.getByRole('dialog', { name: 'New user' });
  await expect(newUser).toBeVisible();
  // Until it has the keyboard, Escape still belongs to the window behind it.
  await newUser.getByLabel('Name').fill('Someone');
  await expect(newUser.getByLabel('Name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'New user' })).toHaveCount(0);
  await expect(win).toBeVisible();

  // Close with the button; focus returns to the menu.
  await closeSettings(page);
  await expect(menuTitle(page, 'Setup')).toBeFocused();

  // Switch to Output Settings again, edit, and close: the guard asks again.
  await openSettings(page, 'Setup', 'Output Settings');
  await settingsWindow(page).getByLabel('Frame rate (Hz)').fill('31');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Discard unsaved changes?' })).toBeVisible();
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(settingsWindow(page)).toHaveCount(0);
});

test('the Settings window in the light theme and at a phone width', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await setTheme(page, 'Light');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await openSettings(page, 'Setup', 'Output Settings');
  await shot(page, 'settings-light-1366');
  await closeSettings(page);
  await openSettings(page, 'Admin', 'Users');
  await shot(page, 'settings-users-light-1366');
  await closeSettings(page);

  await menuTitle(page, 'Setup').click();
  await shot(page, 'menu-setup-light');
  await page.keyboard.press('Escape');

  // Phone width: full-screen window, the sidebar becomes a select.
  await page.setViewportSize(PHONE);
  const win = await openSettings(page, 'Admin', 'Users');
  const box = (await win.boundingBox())!;
  expect(Math.round(box.width)).toBe(PHONE.width);
  expect(Math.round(box.height)).toBe(PHONE.height);
  const picker = win.getByRole('combobox', { name: 'Section' });
  await expect(picker).toHaveValue('adminUsers');
  await expect(win.getByRole('navigation').getByRole('button')).toHaveCount(0);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await shot(page, 'settings-light-phone');
  await picker.selectOption('adminSettings');
  await expect(sectionTitle(page)).toHaveText('General settings');
  await shot(page, 'settings-settings-light-phone');
  await closeSettings(page);

  await setTheme(page, 'Dark');
  await openSettings(page, 'Setup', 'Output Settings');
  await shot(page, 'settings-dark-phone');
  await closeSettings(page);
  // The menus fit a phone screen too.
  await menuTitle(page, 'Admin').click();
  const menu = page.getByRole('menu');
  const menuBox = (await menu.boundingBox())!;
  expect(menuBox.x).toBeGreaterThanOrEqual(0);
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(PHONE.width);
  await shot(page, 'menu-admin-dark-phone');
  await page.keyboard.press('Escape');
});

test('a Programmer sees only the setup screens their role allows', async ({ page }) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Pat', '1357');
  await expect(page.getByRole('menubar').getByRole('menuitem')).toHaveText([
    'File',
    'Setup',
    'View',
    'Help',
  ]);
  await menuTitle(page, 'Setup').click();
  await expect(page.getByRole('menu').getByRole('menuitem')).toHaveText([
    'Control surfaces',
    'ProPresenter triggers',
    'Integrations',
  ]);
  await page.getByRole('menuitem', { name: 'Integrations' }).click();
  const win = settingsWindow(page);
  await expect(sectionTitle(page)).toHaveText('Integrations');
  // Control surfaces left the Settings window: they live on the Consoles page.
  await expect(win.getByRole('navigation').getByRole('button')).toHaveText([
    'ProPresenter triggers',
    'Integrations',
  ]);
  await closeSettings(page);
  // None of the moved screens is in Add panel.
  await page.getByRole('button', { name: 'Add panel' }).click();
  const items = page.getByTestId('add-panel-menu').getByRole('menuitem');
  await expect(items.filter({ hasText: /Users|Audit|Settings|Integrations/ })).toHaveCount(0);
  await expect(items.filter({ hasText: /^Patch/ })).toHaveCount(1);
});

test('an Operator has no Setup or Admin menu, and a locked layout never gets them', async ({
  page,
  browser,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByRole('menubar').getByRole('menuitem')).toHaveText(['View', 'Help']);

  // Another browser context: the first one is signed in as Sarah.
  const lockedContext = await browser.newContext({ viewport: DESKTOP });
  const lockedPage = await lockedContext.newPage();
  await lockedPage.setViewportSize(DESKTOP);
  await signIn(lockedPage, 'Locked', '9753');
  // A Programmer would have Setup; this one's layout is locked, so the menu bar is File, View and Help.
  await expect(lockedPage.getByRole('menubar').getByRole('menuitem')).toHaveText([
    'File',
    'View',
    'Help',
  ]);
  await expect(lockedPage.getByRole('button', { name: 'Add panel' })).toHaveCount(0);
  await lockedContext.close();
});

test('Help: About shows the version and licence; API documentation opens', async ({
  page,
  context,
}) => {
  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await pickMenuItem(page, 'Help', 'About Beacon');
  const about = page.getByRole('dialog', { name: 'About Beacon' });
  await expect(about).toBeVisible();
  await expect(about.getByTestId('about-version')).toContainText(/Version \d/);
  await expect(about).toContainText('GPL-3.0');
  await expect(about).toContainText('Open Fixture Library');
  await shot(page, 'about-dark');
  await page.keyboard.press('Escape');
  await expect(about).toHaveCount(0);
  await expect(menuTitle(page, 'Help')).toBeFocused();

  const popup = context.waitForEvent('page');
  await pickMenuItem(page, 'Help', 'API documentation');
  const docs = await popup;
  await docs.waitForLoadState();
  expect(new URL(docs.url()).pathname).toBe('/api/docs');
  await docs.close();
});

test('a layout saved before the move loses the moved panels and keeps the rest', async ({
  page,
}) => {
  await forgetLayouts('Admin', '1234');
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const panel = (id: string, title: string) => ({ id, contentComponent: id, title });
  // What an earlier version saved: Shows and Patch, with Output Settings and Users as tabs.
  await admin.saveCurrentLayout({
    dockview: {
      grid: {
        root: {
          type: 'branch',
          data: [
            {
              type: 'leaf',
              data: {
                views: ['shows', 'outputSettings', 'adminUsers'],
                activeView: 'outputSettings',
                id: '1',
              },
              size: 683,
            },
            {
              type: 'leaf',
              data: { views: ['patch', 'adminAudit'], activeView: 'patch', id: '2' },
              size: 683,
            },
          ],
          size: 600,
        },
        width: 1366,
        height: 600,
        orientation: 'HORIZONTAL',
      },
      panels: {
        shows: panel('shows', 'Shows'),
        outputSettings: panel('outputSettings', 'Output Settings'),
        adminUsers: panel('adminUsers', 'Users'),
        patch: panel('patch', 'Patch'),
        adminAudit: panel('adminAudit', 'Audit log'),
      },
      activeGroup: '1',
    },
    popouts: [],
    savedAt: '2026-01-01T00:00:00.000Z',
  });

  await page.setViewportSize(DESKTOP);
  await signIn(page, 'Admin', '1234');
  await expect(page.getByRole('tab', { name: 'Shows' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Patch' })).toBeVisible();
  await expect(page.getByRole('tab')).toHaveCount(2);
  await expect(page.getByRole('tab', { name: 'Output Settings' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Users' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Audit log' })).toHaveCount(0);
  await expect(page.getByText('Setup and Admin screens now open from the menu bar')).toBeVisible();
  await shot(page, 'migrated-layout-dark');
  // The screens are one menu pick away.
  await openSettings(page, 'Admin', 'Audit log');
  await closeSettings(page);
  await forgetLayouts('Admin', '1234');
});
