import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await expect(page.getByRole('heading', { name: 'Beacon' })).toBeVisible();
  await shot(page, `login-${name.toLowerCase()}`);
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('admin signs in, opens the 3D visualizer and creates a show', async ({ page }) => {
  await signIn(page, 'Admin', '1234');

  // Workspace: top bar, panels and the live status bar.
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await expect(page.getByText('Connected')).toBeVisible();

  // Add panel -> 3D Visualizer: it asks for a show first.
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /3D Visualizer/ }).click();
  await expect(
    page.getByRole('tabpanel', { name: '3D Visualizer' }).getByText(/No show is open/),
  ).toBeVisible();

  // A mutating command through the same origin: create a show with a new venue.
  await page.getByRole('button', { name: 'New show' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Sunday Service');
  await page.getByLabel('New venue name').fill('Main Sanctuary');
  await page.getByRole('button', { name: 'Create show' }).click();
  await expect(page.getByTestId('show-row-Sunday Service')).toBeVisible();
  await page.getByTestId('show-row-Sunday Service').getByRole('button', { name: 'Open' }).click();
  // With a show open the visualizer loads (lazily) and shows its toolbar and canvas.
  const visualizer = page.getByTestId('visualizer3d');
  await expect(visualizer).toBeVisible();
  await expect(visualizer.getByLabel('3D view of the stage')).toBeVisible();
  await expect(visualizer.getByTestId('viz-view-label')).toHaveText('On stage');
  await shot(page, 'workspace-admin');

  // The output monitor shows a live 512-channel grid for the selected universe.
  await page.getByRole('tab', { name: 'Output Monitor' }).click();
  await expect(page.getByRole('list', { name: /Universe 1/ }).first()).toBeVisible();
  await shot(page, 'output-monitor');

  // Show Lock toggles and shows a clear locked state.
  await page.getByRole('button', { name: /Show unlocked/ }).click();
  await expect(page.getByRole('button', { name: /Show locked/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  // Unlock again: later specs share this server and need an unlocked show.
  await page.getByRole('button', { name: /Show locked/ }).click();
  await expect(page.getByRole('button', { name: /Show unlocked/ })).toBeVisible();

  // Sign out returns to the login screen.
  await page.getByRole('button', { name: 'Admin', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await expect(page.getByLabel('Name')).toBeVisible();
});

test('operator sees only the panels they may use', async ({ page }) => {
  await signIn(page, 'Sarah', '2468');
  await page.getByRole('button', { name: 'Add panel' }).click();
  await expect(page.getByRole('menuitem', { name: /Output Monitor/ })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: /Output Settings/ })).toHaveCount(0);
  await expect(page.getByRole('menuitem', { name: /Channel Test/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await shot(page, 'workspace-operator');
});
