import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** Helpers for the menu bar and the Settings window it opens. */

export type MenuName = 'File' | 'Setup' | 'Admin' | 'View' | 'Help';

/** The Settings window. */
export const settingsWindow = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Settings', exact: true });

/** The title of the section on show in the Settings window. */
export const sectionTitle = (page: Page): Locator =>
  settingsWindow(page).getByTestId('settings-section-title');

/** Open a menu from the bar and pick an item. */
export async function pickMenuItem(
  page: Page,
  menu: MenuName,
  item: string | RegExp,
): Promise<void> {
  await page.getByRole('menubar').getByRole('menuitem', { name: menu, exact: true }).click();
  await page.getByRole('menu').getByRole('menuitem', { name: item }).click();
}

/** Setup or Admin menu item -> the Settings window, open at that section. */
export async function openSettings(
  page: Page,
  menu: 'Setup' | 'Admin',
  item: string | RegExp,
): Promise<Locator> {
  await pickMenuItem(page, menu, item);
  const window = settingsWindow(page);
  await expect(window).toBeVisible();
  return window;
}

/** Close the Settings window with its close button. */
export async function closeSettings(page: Page): Promise<void> {
  await settingsWindow(page).getByRole('button', { name: 'Close settings' }).click();
  await expect(settingsWindow(page)).toHaveCount(0);
}

/** View > Theme > <theme>. */
export async function setTheme(page: Page, theme: string): Promise<void> {
  await pickMenuItemRadio(page, 'View', theme);
}

/**
 * Click an item of a submenu the way a hand would: the pointer travels there. Radix closes a
 * submenu whose pointer jumps across the parent menu in one step, which is what a plain
 * `click()` does when the submenu opened on the left (a menu near the right edge of the screen).
 */
export async function clickSubmenuItem(page: Page, item: Locator): Promise<void> {
  const box = await item.boundingBox();
  if (!box) throw new Error('the submenu item is not on screen');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
  await page.mouse.down();
  await page.mouse.up();
}

async function pickMenuItemRadio(page: Page, menu: MenuName, item: string): Promise<void> {
  await page.getByRole('menubar').getByRole('menuitem', { name: menu, exact: true }).click();
  await page.getByRole('menuitemradio', { name: item }).click();
}
