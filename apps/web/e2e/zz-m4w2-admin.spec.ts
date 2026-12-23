import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { BASE, seedService } from './m4-seed.js';
import { clickSubmenuItem, openSettings } from './menu.js';

/**
 * M4-W2: the web against the real M4 server. Live state (masters, Show Lock with who and when,
 * the settings every role reads, the layout lock), the Admin screens (Users, Role permissions,
 * API tokens, Settings, Audit log), server-backed layouts and deleting the open show.
 *
 * Sorts last: it leaves the server without an open show.
 */

const SHOTS = process.env['E2E_SHOTS'];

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

async function adminClient(): Promise<BeaconClient> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  await client.rawCommand('show.unlock', {}).catch(() => undefined);
  return client;
}

async function forgetAdminLayout(client: BeaconClient): Promise<void> {
  for (const mine of await client.listLayouts()) {
    if (mine.scope === 'user') await client.deleteLayout(mine.id);
  }
}

async function userId(client: BeaconClient, name: string): Promise<string> {
  const user = (await client.listUsers()).find((candidate) => candidate.name === name);
  if (!user) throw new Error(`no user ${name}`);
  return user.id;
}

test.beforeEach(async () => {
  await forgetAdminLayout(await adminClient());
});
test.afterEach(async () => {
  const admin = await adminClient();
  await forgetAdminLayout(admin);
  await admin
    .rawCommand('user.update', { userId: await userId(admin, 'Sarah'), layoutLocked: false })
    .catch(() => undefined);
  await admin
    .rawCommand('settings.update', {
      'playback.confirmRestoreHouse': false,
      'playback.confirmReleaseAll': true,
      'playback.restoreHouseReleaseSec': 1,
    })
    .catch(() => undefined);
});

test('an Operator screen follows masters, Show Lock, settings and the layout lock live', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { client: admin } = await seedService();
  const sarah = await userId(admin, 'Sarah');
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByRole('button', { name: 'GO', exact: true })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();

  // Blackout pushed by the server shows at once, and nothing polls GET /playback.
  await page.waitForLoadState('networkidle');
  let polls = 0;
  page.on('request', (request) => {
    if (request.method() === 'GET' && new URL(request.url()).pathname.endsWith('/playback')) {
      polls++;
    }
  });
  await admin.rawCommand('master.blackout.toggle', { on: true });
  await expect(page.getByText(/BLACKOUT: all output/)).toBeVisible();
  await admin.rawCommand('master.grand.set', { level: 0.5 });
  await expect(page.locator('[data-fader="grand"]')).toContainText('50');
  await admin.rawCommand('master.blackout.toggle', { on: false });
  await expect(page.getByText(/BLACKOUT: all output/)).toHaveCount(0);
  await page.waitForTimeout(3500);
  expect(polls).toBe(0);

  // Show Lock by somebody else: who and when are on the button and in the Service panel.
  await admin.rawCommand('show.lock', {});
  const locked = page.getByRole('button', { name: 'Show locked' }).first();
  await expect(locked).toBeVisible();
  await expect(locked).toHaveAttribute('title', /Locked by Admin at /);
  await expect(page.locator('[data-role="lock-info"]')).toContainText('Locked by Admin');
  await shot(page, 'service-lock-info');
  await admin.rawCommand('show.unlock', {});
  await expect(page.getByRole('button', { name: 'Show unlocked' }).first()).toBeVisible();

  // Settings every role reads: the Admin turns confirmation on, the Operator's button follows.
  await admin.rawCommand('settings.update', { 'playback.confirmRestoreHouse': true });
  await expect(page.getByText(/Press and hold for 1 second/)).toHaveCount(0);
  await page.getByRole('button', { name: /Restore House Look/ }).click();
  const confirm = page.getByRole('dialog', { name: 'Restore the house look?' });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await admin.rawCommand('settings.update', { 'playback.confirmReleaseAll': false });
  await page.getByRole('button', { name: 'Release all' }).click();
  await expect(page.getByRole('dialog', { name: 'Release all cuelists?' })).toHaveCount(0);

  // The layout lock reaches a signed-in user without a reload.
  await admin.rawCommand('user.update', { userId: sarah, layoutLocked: true });
  await expect(page.getByRole('button', { name: 'Add panel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Layout' })).toHaveCount(0);
  await admin.rawCommand('user.update', { userId: sarah, layoutLocked: false });
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
});

test('Users: create, change role, reset PIN, delete; not yourself', async ({ page }) => {
  const admin = await adminClient();
  await signIn(page, 'Admin', '1234');
  await openSettings(page, 'Admin', /^Users/);

  await page.getByRole('button', { name: 'New user' }).click();
  const dialog = page.getByRole('dialog', { name: 'New user' });
  await dialog.getByRole('button', { name: 'Create user' }).click();
  await expect(dialog.getByText('Enter a name.')).toBeVisible();
  await expect(dialog.getByText('The PIN is too short.')).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Tess');
  await dialog.getByLabel('Role').selectOption('programmer');
  await dialog.getByLabel('PIN', { exact: true }).fill('4321');
  await dialog.getByLabel('Repeat PIN').fill('4320');
  await dialog.getByRole('button', { name: 'Create user' }).click();
  await expect(dialog.getByText('The PINs do not match.')).toBeVisible();
  await dialog.getByLabel('Repeat PIN').fill('4321');
  await dialog.getByRole('button', { name: 'Create user' }).click();
  const row = page.getByTestId('user-row-Tess');
  await expect(row).toBeVisible();
  await shot(page, 'admin-users-list');

  await row.getByLabel('Role of Tess').selectOption('operator');
  await expect
    .poll(async () => (await admin.listUsers()).find((u) => u.name === 'Tess')?.role)
    .toBe('operator');
  await row.getByLabel('Layout locked for Tess').click();
  await expect
    .poll(async () => (await admin.listUsers()).find((u) => u.name === 'Tess')?.layoutLocked)
    .toBe(true);

  await row.getByRole('button', { name: 'Reset PIN' }).click();
  const pinDialog = page.getByRole('dialog', { name: 'Reset PIN for Tess' });
  await pinDialog.getByLabel('PIN', { exact: true }).fill('9876');
  await pinDialog.getByLabel('Repeat PIN').fill('9876');
  await pinDialog.getByRole('button', { name: 'Set PIN' }).click();
  await expect(page.getByText('New PIN set for Tess.')).toBeVisible();
  await new BeaconClient({ baseUrl: BASE }).login({ name: 'Tess', pin: '9876' });

  // You cannot delete or demote yourself.
  const self = page.getByTestId('user-row-Admin');
  await expect(self.getByRole('button', { name: 'Delete' })).toBeDisabled();
  await expect(self.getByLabel('Role of Admin')).toBeDisabled();

  await row.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete user?' });
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect(row).toHaveCount(0);
  expect((await admin.listUsers()).some((u) => u.name === 'Tess')).toBe(false);
});

test('Role permissions: toggle, save, warn about your own role, reset', async ({ page }) => {
  const admin = await adminClient();
  await signIn(page, 'Admin', '1234');
  await openSettings(page, 'Admin', /^Role permissions/);

  const rdm = page.getByLabel('Operator: View RDM devices and sensors');
  await expect(rdm).toBeChecked();
  await rdm.uncheck();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Role permissions saved.')).toBeVisible();
  expect((await admin.getRolePermissions()).overrides).toEqual({ operator: { 'rdm.view': false } });
  expect((await admin.getRolePermissions()).effective.operator).not.toContain('rdm.view');
  await shot(page, 'admin-roles');

  // Taking something away from your own role asks first.
  await page.getByLabel('Admin: Edit their own layouts').uncheck();
  await expect(page.getByText(/remove permissions from your own role/)).toBeVisible();
  await page.getByRole('button', { name: 'Save changes' }).click();
  const confirm = page.getByRole('dialog', { name: 'Remove your own permissions?' });
  await expect(confirm).toContainText('layout.edit');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  expect((await admin.getRolePermissions()).overrides).toEqual({ operator: { 'rdm.view': false } });
  await page.getByRole('button', { name: 'Discard changes' }).click();

  // Admins always keep Users and Server settings.
  await expect(page.getByLabel('Admin: Users, roles and permissions')).toBeDisabled();

  await page.getByRole('button', { name: 'Reset to defaults' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  // The message of the first save may still be there.
  await expect.poll(async () => (await admin.getRolePermissions()).overrides).toEqual({});
});

test('API tokens: the secret is shown once; revoking stops the token', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const admin = await adminClient();
  await signIn(page, 'Admin', '1234');
  await openSettings(page, 'Admin', /^API tokens/);

  await page.getByRole('button', { name: 'New token' }).click();
  const dialog = page.getByRole('dialog', { name: 'New API token' });
  await dialog.getByRole('button', { name: 'Create token' }).click();
  await expect(dialog.getByText('Enter a name.')).toBeVisible();
  await dialog.getByLabel('Name', { exact: true }).fill('Companion');
  await dialog.getByRole('radio', { name: 'Chosen permissions' }).check();
  await dialog.getByRole('button', { name: 'Create token' }).click();
  await expect(dialog.getByText('Choose at least one permission.')).toBeVisible();
  await dialog.getByLabel('playback.run').check();
  await dialog.getByLabel('show.view').check();
  await dialog.getByLabel('Expires').fill('2020-01-01');
  await dialog.getByRole('button', { name: 'Create token' }).click();
  await expect(dialog.getByText('Choose a date in the future.')).toBeVisible();
  await dialog.getByLabel('Expires').fill('');
  await dialog.getByRole('button', { name: 'Create token' }).click();

  const secretDialog = page.getByRole('dialog', { name: /Token "Companion" created/ });
  await expect(secretDialog.getByRole('alert')).toContainText('shown only once');
  const secret = (await secretDialog.getByTestId('token-secret').textContent()) ?? '';
  expect(secret.length).toBeGreaterThan(20);
  await shot(page, 'admin-token-secret');
  await secretDialog.getByRole('button', { name: 'Copy secret' }).click();
  await expect(page.getByText('Secret copied.')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
  await secretDialog.getByRole('button', { name: 'I have saved it' }).click();

  // Gone for good: neither the list nor the page shows it again.
  const row = page.getByTestId('token-row-Companion');
  await expect(row).toContainText('Active');
  await expect(row).toContainText('2 permissions');
  expect(await page.content()).not.toContain(secret);

  const token = new BeaconClient({ baseUrl: BASE, token: secret });
  expect((await token.me()).token?.name).toBe('Companion');
  await row.getByRole('button', { name: 'Revoke' }).click();
  await page
    .getByRole('dialog', { name: 'Revoke token?' })
    .getByRole('button', { name: 'Revoke' })
    .click();
  await expect(row).toContainText('Revoked');
  await expect(token.me()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect((await admin.listTokens()).find((t) => t.name === 'Companion')?.revokedAt).toBeDefined();
});

test('Settings: validate, save and apply to Operators', async ({ page }) => {
  const admin = await adminClient();
  await signIn(page, 'Admin', '1234');
  await openSettings(page, 'Setup', /^General settings/);

  const confirmAll = page.getByLabel('Ask before Release All');
  await expect(confirmAll).toBeChecked();
  await confirmAll.uncheck();
  const release = page.getByLabel('House look release time (seconds)');
  await release.fill('4000');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Use 0 to 3600 seconds.')).toBeVisible();
  await release.fill('2.5');
  await page.getByLabel('Back uses its own fade time').check();
  await page.getByLabel('Back time (seconds)').fill('3');
  await page.getByLabel('Listen address').fill('0.0.0.0');
  await expect(page.getByText('Network changes apply after the server restarts.')).toBeVisible();
  await page.getByLabel('Listen address').fill('127.0.0.1');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await shot(page, 'admin-settings');

  const settings = await admin.getSettings();
  expect(settings['playback.confirmReleaseAll']).toBe(false);
  expect(settings['playback.restoreHouseReleaseSec']).toBe(2.5);
  expect(settings['playback.backTimeSec']).toBe(3);
  expect((await admin.getUiSettings())['playback.confirmReleaseAll']).toBe(false);
  await admin.rawCommand('settings.update', { 'playback.backTimeSec': null });
});

test('Audit log: filters, infinite scroll and the input of an entry', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = await adminClient();
  // More rows than one page (100): quick, harmless commands.
  for (let i = 0; i < 130; i++) {
    await admin.rawCommand('master.grand.set', { level: 1 });
    if (i % 40 === 39) await page.waitForTimeout(1200); // stay under the rate limit
  }
  await admin.rawCommand('cuelist.go', { cuelistId: crypto.randomUUID() }).catch(() => undefined);

  await signIn(page, 'Admin', '1234');
  await openSettings(page, 'Admin', /^Audit log/);
  const rows = page.getByTestId('audit-row');
  await expect(rows.first()).toBeVisible();
  await expect(rows).toHaveCount(100);

  // Scrolling to the end loads the next, older page (the X-Next-Cursor of the first).
  await page.getByTestId('audit-list').evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await expect.poll(async () => rows.count()).toBeGreaterThan(100);
  await shot(page, 'admin-audit-scrolled');

  // Filters: only failures; only the API; a category; an actor.
  await page.getByLabel('Result').selectOption('false');
  await expect(rows.first()).toContainText('cuelist.go');
  await expect(rows.first()).toContainText('NOT_FOUND');
  await page.getByLabel('Result').selectOption('');
  await page.getByLabel('Via').selectOption('mcp');
  await expect(page.getByText('Nothing matches these filters.')).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();
  await page.getByLabel('Category').selectOption('playback');
  await page.getByLabel('Who', { exact: true }).fill('Admin');
  await expect(rows.filter({ hasText: 'master.grand.set' }).first()).toBeVisible();
  await page.getByLabel('Who', { exact: true }).fill('nobody-by-this-name');
  await expect(page.getByText('Nothing matches these filters.')).toBeVisible();
  await page.getByLabel('Who', { exact: true }).fill('');

  // The detail drawer shows the (redacted) input.
  await page.getByLabel('Category').selectOption('admin');
  await admin.rawCommand('user.create', { name: 'Redact Me', role: 'operator', pin: '5555' });
  await page.getByRole('button', { name: 'Refresh' }).click();
  const create = rows.filter({ hasText: 'user.create' }).first();
  await create.click();
  const detail = page.getByTestId('audit-detail');
  await expect(detail.getByTestId('audit-input')).toContainText('"name": "Redact Me"');
  await expect(detail.getByTestId('audit-input')).toContainText('[redacted]');
  await expect(detail.getByTestId('audit-input')).not.toContainText('5555');
  await shot(page, 'admin-audit-detail');
  await admin.rawCommand('user.delete', { userId: await userId(admin, 'Redact Me') });
});

test('Layouts live on the server: autosave once, named layouts, migration', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const admin = await adminClient();
  const saves = async () => (await admin.listAudit({ category: 'layout', limit: 200 })).entries;

  await signIn(page, 'Admin', '1234');
  await expect(page.getByRole('button', { name: 'Layout' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  const before = (await saves()).length;

  // Three quick changes are one save, once the layout has been left alone.
  for (const name of ['RDM', 'Channel Test', 'Fixture Controls']) {
    await page
      .getByRole('tab', { name })
      .getByRole('button', { name: 'Close panel' })
      .first()
      .click();
  }
  await expect
    .poll(async () => (await admin.listLayouts()).some((l) => l.scope === 'user' && l.current), {
      timeout: 15_000,
    })
    .toBe(true);
  await page.waitForTimeout(3500);
  expect((await saves()).length - before).toBe(1);

  // Back after a reload: the same layout, from the server.
  await page.reload();
  await expect(page.getByRole('button', { name: 'Layout' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Output Monitor' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'RDM' })).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'Channel Test' })).toHaveCount(0);

  // Named layouts: save as, rename, switch, delete.
  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('menuitem', { name: 'Save this page as…' }).click();
  await page.getByLabel('Layout name').fill('Tech rehearsal');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Layout "Tech rehearsal" saved.')).toBeVisible();
  expect(
    (await admin.listLayouts()).filter((l) => !l.current && l.scope === 'user').map((l) => l.name),
  ).toEqual(['Tech rehearsal']);

  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('menuitem', { name: /^Rename page layout/ }).click();
  await clickSubmenuItem(
    page,
    page
      .getByRole('menu', { name: /^Rename page layout/ })
      .getByRole('menuitem', { name: 'Tech rehearsal' }),
  );
  await page.getByLabel('Layout name').fill('Soundcheck');
  await page
    .getByRole('dialog', { name: 'Rename page layout' })
    .getByRole('button', { name: 'Rename page layout' })
    .click();
  await expect
    .poll(async () => (await admin.listLayouts()).some((l) => l.name === 'Soundcheck'))
    .toBe(true);

  await page.getByRole('tab', { name: 'Output Monitor' }).getByRole('button').first().click();
  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('menuitem', { name: 'Soundcheck' }).click();
  await expect(page.getByRole('tab', { name: 'Output Monitor' })).toBeVisible();

  await page.getByRole('button', { name: 'Layout' }).click();
  await page.getByRole('menuitem', { name: /^Delete page layout/ }).click();
  await clickSubmenuItem(
    page,
    page
      .getByRole('menu', { name: /^Delete page layout/ })
      .getByRole('menuitem', { name: 'Soundcheck' }),
  );
  await expect
    .poll(async () => (await admin.listLayouts()).filter((l) => !l.current).length)
    .toBe(0);
  await shot(page, 'layout-menu');

  // Layouts a user kept in the browser before the move are copied to the server, once.
  await admin.rawCommand('user.create', { name: 'Migrator', role: 'programmer', pin: '1212' });
  const migratorId = await userId(admin, 'Migrator');
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
  await context.addInitScript(
    ({ id }) => {
      const key = `beacon.layouts.v1.${id}`;
      if (localStorage.getItem(key)) return;
      localStorage.setItem(
        key,
        JSON.stringify({
          version: 1,
          current: null,
          named: {
            'From the browser': {
              dockview: { grid: {}, panels: {} },
              popouts: [],
              savedAt: '2026-01-01T00:00:00.000Z',
            },
          },
        }),
      );
    },
    { id: migratorId },
  );
  const migrated = await context.newPage();
  await signIn(migrated, 'Migrator', '1212');
  await migrated.getByRole('button', { name: 'Layout' }).click();
  await expect(migrated.getByRole('menuitem', { name: 'From the browser' })).toBeVisible();
  const migrator = new BeaconClient({ baseUrl: BASE });
  await migrator.login({ name: 'Migrator', pin: '1212' });
  expect((await migrator.listLayouts()).map((l) => l.name)).toContain('From the browser');
  await context.close();
  await admin.rawCommand('user.delete', { userId: migratorId });
});

test('Shows: deleting the open show asks to close it first', async ({ page }) => {
  const { client: admin } = await seedService();
  await signIn(page, 'Admin', '1234');
  // Earlier specs left shows with the same name: the open one is the one without an Open button.
  const row = page
    .getByTestId('show-row-Sunday Morning Show')
    .filter({ hasNot: page.getByRole('button', { name: 'Open', exact: true }) });
  await expect(row).toBeVisible();
  const sameName = page.getByTestId('show-row-Sunday Morning Show');
  const before = await sameName.count();
  await row.getByRole('button', { name: 'Delete' }).click();
  const dialog = page.getByRole('dialog', { name: 'Close and delete the open show?' });
  await expect(dialog).toContainText('is open right now');
  await shot(page, 'shows-delete-open');
  await dialog.getByRole('button', { name: 'Close and delete' }).click();
  await expect.poll(async () => (await admin.status()).currentShowId).toBeNull();
  await expect(sameName).toHaveCount(before - 1);
});
