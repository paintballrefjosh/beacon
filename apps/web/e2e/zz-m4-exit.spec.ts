import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { z } from 'zod';
import { BASE, HOUSE_LEVEL, SERVICE_LEVEL, dmx, playbackSchema, seedService } from './m4-seed.js';
import { closeSettings, openSettings } from './menu.js';

/**
 * M4 exit criterion (SPEC §16): "Operator runs a service on a 2-monitor setup with a locked
 * layout."
 *
 * An Admin creates an Operator whose layout is locked, builds the Operator's layout (Service
 * popped out to the second screen, Playback in the main window) and publishes it as the
 * Operator default. The Operator signs in and gets exactly that, with the pop-out window on
 * screen 2; cannot rearrange it; runs the cues with GO; turns Show Lock on and still restores
 * the house look. The Admin's audit log shows the Operator's GOs.
 *
 * Two monitors are faked in the browser with the Window Management API (`getScreenDetails`).
 * The file name sorts after the other specs because it leaves its show open.
 */

const SHOTS = process.env['E2E_SHOTS'];
const OPERATOR = { name: 'Pat', pin: '1357' };

/** Two monitors: a 1440 x 860 main screen and a 1280 x 720 screen to its right. */
const TWO_SCREENS = `
  const screens = [
    { label: 'Main display', isPrimary: true, left: 0, top: 0, width: 1440, height: 860 },
    { label: 'Side display', isPrimary: false, left: 1440, top: 0, width: 1280, height: 720 },
  ];
  window.getScreenDetails = async () => ({ screens });
  const query = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (descriptor) =>
    descriptor && descriptor.name === 'window-management'
      ? Promise.resolve({ state: 'granted', onchange: null })
      : query(descriptor);

  // Headless Chromium opens every pop-up at 0,0. Pretend the window manager placed pop-ups
  // where they were asked to go (and keeps them where moveTo/resizeTo put them).
  const geometry = {};
  const open = window.open.bind(window);
  window.__popoutGeometry = geometry;
  window.open = (url, target, features) => {
    const wanted = Object.fromEntries(
      String(features || '').split(',').map((part) => part.split('=')),
    );
    if (target && wanted.left !== undefined) {
      geometry[target] = {
        left: Number(wanted.left), top: Number(wanted.top),
        width: Number(wanted.width), height: Number(wanted.height),
      };
    }
    return open(url, target, features);
  };
  try {
    const mine = window.opener && window.opener.__popoutGeometry
      ? window.opener.__popoutGeometry[window.name] : null;
    if (mine) {
      for (const [name, key] of [['screenX', 'left'], ['screenLeft', 'left'], ['screenY', 'top'],
        ['screenTop', 'top'], ['outerWidth', 'width'], ['outerHeight', 'height']]) {
        Object.defineProperty(window, name, { configurable: true, get: () => mine[key] });
      }
      window.moveTo = (x, y) => { mine.left = x; mine.top = y; };
      window.resizeTo = (w, h) => { mine.width = w; mine.height = h; };
    }
  } catch { /* not a pop-up of ours */ }
`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m4w2-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function twoMonitorContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  await context.addInitScript(TWO_SCREENS);
  return context;
}

const layoutsSchema = z.array(
  z.object({
    name: z.string(),
    scope: z.string(),
    current: z.boolean(),
    role: z.string().optional(),
    // A layout is one document with a snapshot per page; the Admin built this one on Custom.
    payload: z.object({
      version: z.literal(2),
      activePage: z.string().optional(),
      pages: z.record(
        z.string(),
        z.object({
          dockview: z.unknown(),
          popouts: z.array(
            z.object({
              groupId: z.string(),
              bounds: z.object({ left: z.number(), top: z.number() }),
              screen: z.object({ label: z.string() }).optional(),
            }),
          ),
        }),
      ),
    }),
  }),
);

/**
 * Leave the shared server as the other specs expect it (also when this one fails): no Operator
 * default layout, no Show Lock and the Admin's own working layout gone.
 */
test.afterEach(async () => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  await admin.rawCommand('show.unlock', {}).catch(() => undefined);
  await admin.unpublishLayout('operator').catch(() => undefined);
  for (const mine of (await admin.listLayouts()).filter((l) => l.scope === 'user' && l.current)) {
    await admin.deleteLayout(mine.id);
  }
});

test('an Operator runs a service on two monitors with a locked layout', async ({ browser }) => {
  test.setTimeout(240_000);
  const { client: admin } = await seedService();

  // ---- the Admin creates the Operator, with a locked layout --------------------------------
  const adminContext = await twoMonitorContext(browser);
  const adminPage = await adminContext.newPage();
  // Wide enough that every tab of the default Admin layout is visible and can be closed.
  await adminPage.setViewportSize({ width: 3000, height: 900 });
  await signIn(adminPage, 'Admin', '1234');
  await expect(adminPage.getByRole('button', { name: 'Add panel' })).toBeVisible();

  await openSettings(adminPage, 'Admin', /^Users/);
  await adminPage.getByRole('button', { name: 'New user' }).click();
  const newUser = adminPage.getByRole('dialog', { name: 'New user' });
  await newUser.getByLabel('Name', { exact: true }).fill(OPERATOR.name);
  await newUser.getByLabel('PIN', { exact: true }).fill(OPERATOR.pin);
  await newUser.getByLabel('Repeat PIN').fill(OPERATOR.pin);
  await newUser.getByLabel("Lock this user's layout").check();
  await newUser.getByRole('button', { name: 'Create user' }).click();
  const row = adminPage.getByTestId(`user-row-${OPERATOR.name}`);
  await expect(row).toBeVisible();
  await expect(row.getByRole('checkbox')).toBeChecked();
  await shot(adminPage, 'admin-users');
  await closeSettings(adminPage);

  // ---- the Admin builds the Operator's layout ----------------------------------------------
  // Keep Playback and Channel Test (two groups), close the rest, put Service next to Channel
  // Test, close Channel Test: Service and Playback in separate groups.
  const keep = /^(Playback|Channel Test)$/;
  for (let guard = 0; guard < 40; guard++) {
    const tab = adminPage.locator('.dv-tab').filter({ hasNotText: keep }).first();
    if ((await tab.count()) === 0) break;
    await tab.getByRole('button', { name: 'Close panel' }).click();
  }
  await expect(adminPage.locator('.dv-tab')).toHaveCount(2);
  await adminPage.getByRole('tab', { name: 'Channel Test' }).click();
  await adminPage.getByRole('button', { name: 'Add panel' }).click();
  await adminPage.getByRole('menuitem', { name: /^Service/ }).click();
  await adminPage
    .getByRole('tab', { name: 'Channel Test' })
    .getByRole('button', { name: 'Close panel' })
    .click();
  await expect(adminPage.locator('.dv-tab')).toHaveCount(2);

  // Pop the Service group out onto the second screen.
  const serviceTab = adminPage.getByRole('tab', { name: 'Service' });
  const group = adminPage.locator('.dv-groupview').filter({ has: serviceTab });
  await group.getByRole('button', { name: 'Open in a new window' }).click();
  const popupPromise = adminPage.waitForEvent('popup');
  await adminPage.getByRole('menuitem', { name: /Side display/ }).click();
  const adminPopup = await popupPromise;
  await expect(adminPopup.getByRole('button', { name: 'GO', exact: true })).toBeVisible();
  await shot(adminPage, 'admin-layout-built');

  // The layout autosaves to the server (debounced); publish it as the Operator default.
  await adminPage.getByRole('button', { name: 'Layout' }).click();
  await adminPage.getByRole('menuitem', { name: 'Publish as default for role…' }).click();
  const publish = adminPage.getByRole('dialog', { name: 'Publish as default for a role' });
  await publish.getByRole('radio', { name: /Operator/ }).check();
  await publish.getByRole('button', { name: 'Publish' }).click();
  await expect(adminPage.getByText('Published as the default layout for Operator.')).toBeVisible();

  const published = await admin.request('GET', '/layouts/default', {
    query: { role: 'operator' },
    schema: layoutsSchema.element,
  });
  expect(published.scope).toBe('role');
  expect(published.payload.activePage).toBe('custom');
  const popouts = published.payload.pages['custom']?.popouts ?? [];
  expect(popouts).toHaveLength(1);
  expect(popouts[0]?.screen?.label).toBe('Side display');
  expect(popouts[0]?.bounds.left).toBeGreaterThanOrEqual(1440);
  await adminContext.close();

  // ---- the Operator signs in: the published layout, on two screens -------------------------
  const operatorContext = await twoMonitorContext(browser);
  const popups: Page[] = [];
  operatorContext.on('page', (page) => popups.push(page));
  const page = await operatorContext.newPage();
  await signIn(page, OPERATOR.name, OPERATOR.pin);
  await expect(page.getByRole('tab', { name: 'Playback' })).toBeVisible();
  await expect.poll(() => popups.length).toBeGreaterThanOrEqual(2); // the main page and the pop-out
  const service = popups.find((candidate) => candidate !== page);
  if (!service) throw new Error('the Service pop-out did not open');
  await expect(service.getByRole('button', { name: 'GO', exact: true })).toBeVisible();
  await expect.poll(() => service.evaluate(() => window.screenX)).toBeGreaterThanOrEqual(1440);
  await shot(page, 'operator-main');
  await shot(service, 'operator-popout');

  // ---- and cannot rearrange it -------------------------------------------------------------
  await expect(page.getByRole('button', { name: 'Add panel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Layout' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Close panel' })).toHaveCount(0);
  await expect(service.getByRole('button', { name: 'Close panel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Float this panel group' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Open in a new window' })).toHaveCount(0);
  const operator = new BeaconClient({ baseUrl: BASE });
  await operator.login({ name: OPERATOR.name, pin: OPERATOR.pin });
  expect((await operator.me()).user?.layoutLocked).toBe(true);
  await expect(
    operator.saveCurrentLayout({ dockview: {}, popouts: [], savedAt: new Date().toISOString() }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    operator.createLayout('Mine', { dockview: {}, popouts: [], savedAt: 'now' }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  // The workspace never wrote anything for this user either.
  const mine = (await operator.listLayouts()).filter((layout) => layout.scope === 'user');
  expect(mine).toHaveLength(0);

  // ---- run the service ---------------------------------------------------------------------
  const go = service.getByRole('button', { name: 'GO', exact: true });
  const current = service.locator('[data-role="current"]');
  await go.click();
  await expect(current).toContainText('Welcome');
  await go.click();
  await expect(current).toContainText('Worship');
  await go.click();
  await expect(current).toContainText('Message');
  await expect.poll(async () => (await dmx(admin))[0]).toBe(0);
  // The main window's Playback panel follows too.
  // (The show name in the top bar gives way below 1500 px, so look for one that is shown.)
  await expect(page.locator('text=Sunday Morning >> visible=true').first()).toBeVisible();

  // Show Lock on (the top bar of the main window), then Restore House Look still works.
  await page.getByRole('button', { name: 'Show unlocked' }).click();
  await expect(page.getByRole('button', { name: 'Show locked' })).toHaveAttribute(
    'title',
    /Locked by Pat/,
  );
  await expect(service.getByRole('button', { name: 'Show locked' }).first()).toBeVisible();
  await go.click(); // GO is a playback command: allowed while locked
  await expect(current).toContainText('Message');
  const house = service.getByRole('button', { name: /Restore House Look/ });
  // The pop-out window is short: scroll the button into view first, as an operator would.
  await house.scrollIntoViewIfNeeded();
  const box = await house.boundingBox();
  if (!box) throw new Error('no house button');
  await service.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await service.mouse.down();
  await service.waitForTimeout(1300);
  await service.mouse.up();
  // Toasts live in the main window, whichever window the button was pressed in.
  await expect(page.getByText('House look restored.')).toBeVisible();
  await expect
    .poll(async () => {
      const state = await admin.request('GET', '/playback', { schema: playbackSchema });
      return state.cuelists.find((l) => l.name === 'House')?.activeCueNumber ?? null;
    })
    .toBe('1');
  await expect.poll(async () => (await dmx(admin))[0], { timeout: 10_000 }).toBe(HOUSE_LEVEL);
  expect(HOUSE_LEVEL).not.toBe(SERVICE_LEVEL);
  await shot(page, 'operator-locked-house');
  await operatorContext.close();

  // ---- the Admin's audit log shows the Operator's GOs --------------------------------------
  await admin.rawCommand('show.unlock', {});
  // Start the Admin from the built-in layout again (the one saved above has a pop-out).
  for (const mine of (await admin.listLayouts()).filter((l) => l.scope === 'user' && l.current)) {
    await admin.deleteLayout(mine.id);
  }
  const auditContext = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  const auditPage = await auditContext.newPage();
  await signIn(auditPage, 'Admin', '1234');
  await openSettings(auditPage, 'Admin', /^Audit log/);
  await auditPage.getByLabel('Who', { exact: true }).fill(OPERATOR.name);
  await auditPage.getByLabel('Category').selectOption('playback');
  const rows = auditPage.getByTestId('audit-row').filter({ hasText: 'cuelist.go' });
  await expect(rows.first()).toBeVisible();
  expect(await rows.count()).toBeGreaterThanOrEqual(4);
  await expect(rows.first()).toContainText(OPERATOR.name);
  await rows.first().click();
  await expect(auditPage.getByTestId('audit-detail')).toContainText('cuelist.go');
  await shot(auditPage, 'admin-audit');
  await auditContext.close();
});
