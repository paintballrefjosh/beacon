import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { pickMenuItem } from './menu.js';

/**
 * General settings > Sign-in: the shortest PIN for Admins (SPEC §14), the reminder for an Admin
 * whose PIN is shorter, and changing it. Also that the page's content rules let the app run and
 * stop a script that got into it. Own server on E2E_PORT + 44.
 */
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 44;
let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-pin-'));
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
  await server.listen();
  stopServer = async () => {
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
});
test.afterAll(async () => stopServer?.());
test.use({ baseURL: `http://127.0.0.1:${PORT}` });

async function signIn(page: Page, pin: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('page-nav')).toBeVisible();
}

test('an Admin sets the shortest PIN, is reminded, and changes their own', async ({ page }) => {
  const reminder = page.getByText(/Admins now need a PIN of at least 6 digits/);
  await signIn(page, '1234');
  await pickMenuItem(page, 'Setup', 'General settings');
  const win = page.getByRole('dialog', { name: 'Settings', exact: true });
  const length = win.getByLabel('Shortest PIN for Admins (digits)');
  await expect(length).toHaveValue('4');
  await length.fill('6');
  await win.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await expect(reminder).toHaveCount(0);

  await page.context().clearCookies();
  await signIn(page, '1234');
  await expect(reminder).toBeVisible();

  await page.getByRole('button', { name: 'Admin', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Change PIN or password…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change your PIN or password' });
  await dialog.getByLabel('Current PIN or password').fill('1234');
  await dialog.getByLabel('New PIN').fill('12345');
  await expect(dialog.getByText('A PIN needs at least 6 digits.')).toBeVisible();
  await dialog.getByLabel('New PIN').fill('123456');
  await dialog.getByLabel('Repeat it').fill('123456');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Your PIN or password was changed.')).toBeVisible();

  await page.context().clearCookies();
  await signIn(page, '123456');
  await expect(reminder).toHaveCount(0);
});

test('a script that gets into the page does not run', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (m) => m.text().includes('Content Security Policy') && errors.push(m.text()));
  await page.goto('/');
  await expect(page.getByLabel('Name')).toBeVisible();
  // The app itself keeps to the rules.
  expect(errors).toEqual([]);
  const ran = await page.evaluate(async () => {
    const target = window as unknown as { hacked?: boolean };
    document.body.insertAdjacentHTML('beforeend', '<img src="x:" onerror="window.hacked = true">');
    const script = document.createElement('script');
    script.textContent = 'window.hacked = true';
    document.body.append(script);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return target.hacked === true;
  });
  expect(ran).toBe(false);
});
