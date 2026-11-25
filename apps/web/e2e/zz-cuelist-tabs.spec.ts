import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';
import { setTheme } from './menu.js';

/**
 * The Cuelists panel: one tab per cuelist plus a Live tab, in the browser. A layout saved with the
 * old Cue Sheet and Cuelists panels opens as the new panel; the dockview tab is named after the
 * selected cuelist; a running cuelist's tab shows a dot; Live shows the programmer like a cue and
 * Clear hands the lights back. Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/tabs-${name}.png` });
}

/** The same screenshot in the dark and the light theme. */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await shot(page, `${name}-dark`);
  await setTheme(page, 'Light');
  await shot(page, `${name}-light`);
  await setTheme(page, 'Dark');
}

const idList = z.array(z.object({ id: z.string() }));
const programmerSchema = z.object({
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});

/** A layout as it was saved before the Cue Sheet and Cuelists panels became one (see the unit test). */
const LEGACY_LAYOUT = {
  grid: {
    root: {
      type: 'branch',
      data: [
        {
          type: 'branch',
          data: [
            { type: 'leaf', data: { views: ['shows'], activeView: 'shows', id: '1' }, size: 100 },
            { type: 'leaf', data: { views: ['patch'], activeView: 'patch', id: '3' }, size: 100 },
          ],
          size: 0,
        },
        {
          type: 'leaf',
          data: { views: ['cueSheet', 'cuelists'], activeView: 'cueSheet', id: '2' },
          size: 100,
        },
      ],
      size: 100,
    },
    width: 1366,
    height: 700,
    orientation: 'HORIZONTAL',
  },
  panels: {
    shows: { id: 'shows', contentComponent: 'shows', title: 'Shows' },
    cueSheet: {
      id: 'cueSheet',
      contentComponent: 'cueSheet',
      params: { layout: 'horizontal' },
      title: 'Cue Sheet',
    },
    cuelists: { id: 'cuelists', contentComponent: 'cuelists', title: 'Cuelists' },
    patch: { id: 'patch', contentComponent: 'patch', title: 'Patch' },
  },
  activeGroup: '2',
};

test('Cuelists panel: tabs, Live, Clear and a migrated layout', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Tabs Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Tabs', venueId: venue.id })) as {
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
  const lists: Record<string, string> = {};
  for (const [name, count] of [
    ['Worship Set', 4],
    ['Offering', 2],
    ['Walk-in', 1],
  ] as const) {
    const list = (await admin.rawCommand('cuelist.create', { name })) as { id: string };
    lists[name] = list.id;
    for (let n = 1; n <= count; n++) {
      await admin.rawCommand('cue.create', {
        cuelistId: list.id,
        number: String(n),
        name: `${name} ${n}`,
      });
    }
  }
  const offering = await admin.request('GET', `/cuelists/${lists['Offering']}`, {
    schema: z.object({ cues: idList }),
  });
  for (const { id } of offering.cues) {
    await admin.rawCommand('cue.update', {
      cueId: id,
      values: Object.fromEntries(
        fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: 1 } }]),
      ),
    });
  }

  // A programmer with a saved layout from before the panels were merged.
  await admin.rawCommand('user.create', { name: 'Tabs Tester', role: 'programmer', pin: '3434' });
  const user = new BeaconClient({ baseUrl: BASE });
  await user.login({ name: 'Tabs Tester', pin: '3434' });
  await user.saveCurrentLayout({
    dockview: LEGACY_LAYOUT,
    popouts: [],
    savedAt: new Date().toISOString(),
  });

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Tabs Tester');
  for (const digit of '3434') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  // ---- The old layout opens with the new panel in the Cue Sheet's place -----------------------
  await expect(cuelistTab(page, 'Worship Set')).toBeVisible();
  await expect(dockTab(page, 'Cue Sheet')).toHaveCount(0);
  await expect(page.locator('.dv-tab').filter({ hasText: /^Cuelists$/ })).toHaveCount(0);
  await expect(dockTab(page, 'Worship Set')).toHaveCount(1);
  await expect(dockTab(page, 'Shows')).toBeVisible();
  await expect(dockTab(page, 'Patch')).toBeVisible();
  // The Cue Sheet's Horizontal choice came along.
  await expect(page.getByRole('listbox', { name: 'Cues, left to right' })).toBeVisible();
  await shots(page, 'migrated-layout');

  // ---- The strip: Live first, then every cuelist in show order --------------------------------
  const tabs = page.getByRole('tablist', { name: 'Cuelists' }).getByRole('tab');
  await expect(tabs).toHaveText(['Live', 'Worship Set', 'Offering', 'Walk-in', 'House']);
  await expect(page.getByLabel('Cuelist', { exact: true })).toHaveCount(0);
  // The strip never scrolls up and down (no vertical scrollbar), with or without a selected tab.
  const strip = page.getByRole('tablist', { name: 'Cuelists' });
  const verticalScroll = () =>
    strip.evaluate((el) => ({
      scroll: el.scrollHeight - el.clientHeight,
      y: getComputedStyle(el).overflowY,
    }));
  expect(await verticalScroll()).toEqual({ scroll: 0, y: 'hidden' });
  await shots(page, 'tab-strip');

  await cuelistTab(page, 'Offering').click();
  await expect(dockTab(page, 'Offering')).toHaveCount(1);
  await expect(page.getByRole('option', { name: /Cue 1 Offering 1/ })).toBeVisible();
  await expect(page.getByRole('option', { name: /Worship Set 1/ })).toHaveCount(0);

  // ---- A running cuelist: its tab has a dot -----------------------------------------------------
  const running = page.locator('[data-running="true"]');
  await expect(running).toHaveCount(0);
  await user.rawCommand('cuelist.go', { cuelistId: lists['Offering'] });
  await expect(running).toHaveCount(1);
  await expect(running.getByRole('tab', { name: 'Offering' })).toBeVisible();
  await expect(running.getByTestId('tab-running')).toBeVisible();
  await shots(page, 'tab-running');

  // ---- Live: the programmer like a cue, and Clear --------------------------------------------
  await expect(page.getByTestId('live-badge')).toHaveCount(0);
  await user.rawCommand('programmer.setIntensity', {
    fixtureIds: fixtures.map((f) => f.id),
    level: 0.8,
  });
  await expect(page.getByTestId('live-badge')).toHaveText(/^2/);
  await cuelistTab(page, /^Live/).click();
  await expect(dockTab(page, 'Live')).toHaveCount(1);
  const table = page.getByRole('grid', { name: 'Values set by hand' });
  await expect(table.getByText('1 Dim 1')).toBeVisible();
  await expect(table.getByText('2 Dim 2')).toBeVisible();
  await expect(table.locator('[data-attribute="Dimmer"]')).toHaveCount(2);
  await expect(table.locator('[data-attribute="Dimmer"]').first()).toContainText('80%');
  await expect(page.getByTestId('live-owner')).toHaveText("Tabs Tester's Live values");
  await shots(page, 'live-values');

  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect
    .poll(
      async () =>
        Object.keys((await user.request('GET', '/programmer', { schema: programmerSchema })).values)
          .length,
    )
    .toBe(0);
  await expect(page.getByTestId('live-badge')).toHaveCount(0);
  await expect(page.getByText(/Nothing is set by hand/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Clear', exact: true })).toBeDisabled();
  await shots(page, 'live-cleared');

  // ---- The selected tab is remembered with the layout ---------------------------------------------
  await cuelistTab(page, 'Walk-in').click();
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(cuelistTab(page, 'Walk-in')).toHaveAttribute('aria-selected', 'true');
  await expect(dockTab(page, 'Walk-in')).toHaveCount(1);

  // ---- The options menu: rename, then delete --------------------------------------------------
  await page.getByRole('button', { name: 'Options for cuelist Walk-in' }).click();
  await page.getByRole('menuitem', { name: 'Rename and settings…' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Walk-out');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(cuelistTab(page, 'Walk-out')).toBeVisible();
  await expect(dockTab(page, 'Walk-out')).toHaveCount(1);
  await page.getByRole('button', { name: 'Options for cuelist Walk-out' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(cuelistTab(page, 'Walk-out')).toHaveCount(0);
  await expect(tabs).toHaveCount(4);
});
