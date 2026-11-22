import type { Locator, Page } from '@playwright/test';

/**
 * The workspace's own (dockview) tab of a panel. The Cuelists panel has tabs of its own inside it
 * (one per cuelist), and its dockview tab is named after the selected one, so `getByRole('tab')`
 * by that name finds both.
 */
export const dockTab = (page: Page, name: string | RegExp): Locator =>
  page.locator('.dv-tab').filter({ hasText: name });

/** A tab of the tab strip inside the Cuelists panel: a cuelist, or `Live`. */
export const cuelistTab = (page: Page, name: string | RegExp): Locator =>
  page.getByRole('tablist', { name: 'Cuelists' }).getByRole('tab', { name });
