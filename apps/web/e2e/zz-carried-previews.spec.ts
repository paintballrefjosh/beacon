import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * Carried-over values in a cue's contents (Cue Editor and the Cue Edit dialog's Contents tab), and
 * the previews on preset tiles (color swatch, pan/tilt dot, level bar), in a real browser against
 * the real server. Screenshots in dark, dim and light (1366x768) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 30;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-carried-'));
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

async function shots(page: Page, prefix: string, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  for (const value of ['dark', 'dim', 'light']) {
    await page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
    await page.screenshot({ path: `${SHOTS}/${prefix}-${name}-${value}.png` });
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
}

const idList = z.array(z.object({ id: z.string(), number: z.number() }));
const cuelistSchema = z.object({
  cues: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      values: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  ),
});

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** WCAG contrast ratio of an element's text color on the first opaque background above it. */
async function contrastOf(locator: Locator): Promise<number> {
  return locator.evaluate((element) => {
    const parse = (css: string): [number, number, number, number] => {
      const m = css.match(/rgba?\(([^)]+)\)/);
      const p = (m?.[1] ?? '0,0,0')
        .split(/[ ,/]+/)
        .filter(Boolean)
        .map(Number);
      return [p[0] ?? 0, p[1] ?? 0, p[2] ?? 0, p[3] ?? 1];
    };
    const luminance = ([r, g, b]: number[]) => {
      const f = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(r ?? 0) + 0.7152 * f(g ?? 0) + 0.0722 * f(b ?? 0);
    };
    const fg = parse(getComputedStyle(element).color);
    let node: Element | null = element;
    let bg: [number, number, number, number] = [0, 0, 0, 0];
    while (node) {
      bg = parse(getComputedStyle(node).backgroundColor);
      if (bg[3] > 0.99) break;
      node = node.parentElement;
    }
    const a = luminance(fg);
    const b = luminance(bg);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

const raw = (value: number) => ({ kind: 'raw', value });

/** Select a cue in the Cuelists panel, then come back to the Cue Editor tab. */
async function pickCue(page: Page, number: string): Promise<void> {
  await dockTab(page, 'Worship Set').click();
  await page.locator(`[role="row"][data-number="${number}"]`).getByRole('gridcell').first().click();
  await dockTab(page, /^Cue Editor/).click();
}

test('Carried values in cue contents and previews on preset tiles', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Preview Hall' })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', { name: 'Carried', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  // A moving RGB head: dimmer, pan, tilt, red, green, blue.
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'Mover',
    shortName: 'Mover',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: '6ch',
        footprint: 6,
        channels: ['Dimmer', 'Pan', 'Tilt', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map(
          (attribute, offset) => ({ offset, attribute }),
        ),
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 4,
    name: 'Mover {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -3, y: 4, z: 4 },
    spacing: { x: 2, y: 0, z: 0 },
  });
  const fixtures = (await admin.request('GET', '/fixtures', { schema: idList })).sort(
    (x, y) => x.number - y.number,
  );
  const [f1, f2, f3, f4] = fixtures.map((f) => f.id);
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  const make = async (number: string, name: string, mode: string, values: object) => {
    const cue = (await admin.rawCommand('cue.create', {
      cuelistId: list.id,
      number,
      name,
      values,
    })) as { id: string };
    if (mode !== 'blocked') await admin.rawCommand('cue.update', { cueId: cue.id, mode });
    return cue.id;
  };
  const warm = { ColorAdd_R: raw(1), ColorAdd_G: raw(0.55), ColorAdd_B: raw(0.15) };
  await make('1', 'Intro', 'blocked', {
    [f1 as string]: { Dimmer: raw(1), Pan: raw(0.2), Tilt: raw(0.8), ...warm },
    [f2 as string]: { Dimmer: raw(0.6), ColorAdd_B: raw(1) },
    [f3 as string]: { Dimmer: raw(0.4), ColorAdd_R: raw(0.8) },
  });
  await make('2', 'Song', 'tracking', {
    [f1 as string]: { Dimmer: raw(0.25) },
    [f2 as string]: { ColorAdd_G: raw(1) },
  });
  await make('3', 'Bridge', 'tracking', { [f3 as string]: { Dimmer: raw(0.9) } });
  await make('4', 'Outro', 'blocked', { [f4 as string]: { Dimmer: raw(1) } });

  // Presets of every kind.
  const preset = (category: string, name: string, values: Record<string, object>) =>
    admin.rawCommand('preset.record', { category, name, values: { byFixture: values } });
  await preset('Color', 'Warm white', { [f1 as string]: warm, [f2 as string]: warm });
  await preset('Color', 'Red and blue', {
    [f1 as string]: { ColorAdd_R: raw(1) },
    [f2 as string]: { ColorAdd_B: raw(1) },
  });
  await preset('Color', 'Four colors', {
    [f1 as string]: { ColorAdd_R: raw(1) },
    [f2 as string]: { ColorAdd_G: raw(1) },
    [f3 as string]: { ColorAdd_B: raw(1) },
    [f4 as string]: { ColorAdd_R: raw(1), ColorAdd_G: raw(1) },
  });
  await preset('Position', 'Pulpit', { [f1 as string]: { Pan: raw(0.25), Tilt: raw(0.75) } });
  await preset('Position', 'Fan out', {
    [f1 as string]: { Pan: raw(0.1), Tilt: raw(0.6) },
    [f2 as string]: { Pan: raw(0.4), Tilt: raw(0.6) },
    [f3 as string]: { Pan: raw(0.6), Tilt: raw(0.6) },
    [f4 as string]: { Pan: raw(0.9), Tilt: raw(0.6) },
  });
  await preset('Intensity', 'Full', { [f1 as string]: { Dimmer: raw(1) } });
  await preset('Intensity', 'Soft', {
    [f1 as string]: { Dimmer: raw(0.2) },
    [f2 as string]: { Dimmer: raw(0.6) },
  });
  await preset('All', 'Stage look', {
    [f1 as string]: { Dimmer: raw(0.8), Pan: raw(0.5), Tilt: raw(0.5), ...warm },
    [f2 as string]: { Dimmer: raw(0.8), Pan: raw(0.7), Tilt: raw(0.4), ColorAdd_B: raw(1) },
  });
  await preset('Beam', 'Plain', { [f1 as string]: { Zoom: raw(0.5) } });

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  // ---- Cue Editor: carried values are quieter than the ones the cue sets -----------------------
  await addPanel(page, /^Cuelists/);
  await cuelistTab(page, 'Worship Set').click();
  await page.locator('[role="row"][data-number="2"]').getByRole('gridcell').first().click();
  await addPanel(page, /^Cue Editor/);
  await expect(
    page.getByRole('heading', { name: /Cue 2 .* in Worship Set \(Tracking\)/ }),
  ).toBeVisible();
  const row = (fixture: number, attribute: string) =>
    page.locator(
      `[role="rowgroup"][data-fixture="${fixture}"] [role="row"][data-attribute="${attribute}"]`,
    );

  const own = row(1, 'Dimmer');
  const carried = row(1, 'ColorAdd_R');
  await expect(own).toHaveAttribute('data-state', 'recorded');
  await expect(own).not.toHaveAttribute('data-carried', 'true');
  await expect(carried).toHaveAttribute('data-carried', 'true');
  await expect(carried).toHaveAttribute('title', 'Carried from cue 1');
  await expect(carried).toContainText('Tracked from cue 1');
  // Not by color alone: italic type and a lighter text color, readable in every theme.
  await expect(carried.getByRole('button', { name: /^Edit value/ })).toHaveCSS(
    'font-style',
    'italic',
  );
  await expect(own.getByRole('button', { name: /^Edit value/ })).toHaveCSS('font-style', 'normal');
  await expect(carried.getByRole('button', { name: /^Edit value/ })).not.toHaveCSS(
    'color',
    await own
      .getByRole('button', { name: /^Edit value/ })
      .evaluate((e) => getComputedStyle(e).color),
  );
  for (const theme of ['dark', 'dim', 'light']) {
    await page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, theme);
    expect(
      await contrastOf(carried.getByRole('button', { name: /^Edit value/ })),
      `carried value in ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      await contrastOf(own.getByRole('button', { name: /^Edit value/ })),
      `own value in ${theme}`,
    ).toBeGreaterThanOrEqual(4.5);
  }
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
  await shots(page, 'carried', 'cue-editor');

  // ---- The toggle hides what is carried, and the choice is remembered ---------------------------
  const toggle = page.getByRole('button', { name: /^Show carried values/ });
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(carried).toHaveCount(0);
  await expect(
    page.locator('[role="rowgroup"][data-fixture="3"] [data-carried="true"]'),
  ).toHaveCount(0);
  await expect(own).toBeVisible();
  // Remembered in this browser (a reload or another panel starts with the same choice).
  expect(await page.evaluate(() => localStorage.getItem('beacon.cueEditor.showCarried'))).toBe(
    'off',
  );
  await page.getByRole('button', { name: /^Show carried values/ }).click();
  await expect(carried).toBeVisible();

  // ---- A cue that carries nothing has no toggle; one with several sources names each ------------
  await pickCue(page, '3');
  await expect(page.getByRole('heading', { name: /Cue 3 .*\(Tracking\)/ })).toBeVisible();
  await expect(row(1, 'Dimmer')).toHaveAttribute('title', 'Carried from cue 2');
  await expect(row(1, 'ColorAdd_R')).toHaveAttribute('title', 'Carried from cue 1');
  await expect(row(2, 'ColorAdd_G')).toHaveAttribute('title', 'Carried from cue 2');
  await shots(page, 'carried', 'cue-editor-three');
  await pickCue(page, '4');
  await expect(page.getByRole('heading', { name: /Cue 4 /i })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Show carried values/ })).toHaveCount(0);
  await expect(page.locator('[data-carried="true"]')).toHaveCount(0);

  // ---- Editing a carried value makes it one the cue sets ----------------------------------------
  await pickCue(page, '2');
  await expect(page.getByRole('heading', { name: /Cue 2 / })).toBeVisible();
  await carried.getByRole('button', { name: /Edit value of/ }).dblclick();
  await page.getByRole('textbox', { name: /Edit 1 Mover 1 ColorAdd_R/ }).fill('40');
  await page.keyboard.press('Enter');
  await expect(carried).toHaveAttribute('data-state', 'recorded');
  await expect(carried).not.toHaveAttribute('data-carried', 'true');
  await expect(carried).toContainText('40%');
  const cue2 = (
    await admin.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema })
  ).cues.find((c) => c.number === '2');
  expect(cue2?.values[f1 as string]?.['ColorAdd_R']).toEqual({ kind: 'raw', value: 0.4 });

  // ---- The Cue Edit dialog's Contents tab shows the same -----------------------------------------
  await dockTab(page, 'Worship Set').click();
  await dockTab(page, 'Worship Set').click();
  await page.locator('[role="row"][data-number="3"] [data-col="name"]').click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Edit…/ }).click();
  const dialog = page.getByRole('dialog', { name: /^Edit cue/ });
  await dialog.getByRole('tab', { name: 'Contents' }).click();
  await expect(dialog.locator('[data-carried="true"]').first()).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Show carried values/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await shots(page, 'carried', 'dialog');
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // ---- Presets: previews on the tiles ----------------------------------------------------------
  await closeAllPanels(page);
  await addPanel(page, /^Presets/);
  const tabs = page.getByRole('tablist', { name: 'Preset categories' });
  const tile = (name: RegExp) => page.getByRole('button', { name });

  await tabs.getByRole('tab', { name: /^Color/ }).click();
  await expect(tile(/Warm white/).getByRole('img', { name: /^Color #ff/ })).toBeVisible();
  await expect(
    tile(/Red and blue/).getByRole('img', { name: '2 colors: #ff0000, #0000ff' }),
  ).toBeVisible();
  await expect(tile(/Four colors/).getByRole('img', { name: /^4 colors/ })).toBeVisible();
  await expect(
    tile(/Four colors/)
      .getByTestId('preset-preview')
      .locator('[data-count="4"]'),
  ).toBeVisible();
  await shots(page, 'presetprev', 'color');

  await tabs.getByRole('tab', { name: /^Position/ }).click();
  const pulpit = tile(/Pulpit/).getByRole('img', { name: 'Position: 1 pan/tilt target' });
  await expect(pulpit).toBeVisible();
  await expect(pulpit.locator('span')).toHaveCount(1);
  await expect(
    tile(/Fan out/)
      .getByRole('img', { name: 'Position: 4 pan/tilt targets' })
      .locator('span'),
  ).toHaveCount(4);
  await shots(page, 'presetprev', 'position');

  await tabs.getByRole('tab', { name: /^Intensity/ }).click();
  await expect(tile(/Full/).getByRole('img', { name: 'Intensity 100%' })).toBeVisible();
  await expect(tile(/Soft/).getByRole('img', { name: 'Intensity 20% to 60%' })).toBeVisible();
  await expect(tile(/Full/).getByRole('img', { name: /^Color/ })).toHaveCount(0);
  await shots(page, 'presetprev', 'intensity');

  // A mixed preset shows every part, and a beam preset shows nothing extra; tiles keep their size.
  await tabs.getByRole('tab', { name: /^All/ }).click();
  const mixed = tile(/Stage look/);
  await expect(mixed.getByRole('img')).toHaveCount(3);
  await tabs.getByRole('tab', { name: /^Beam/ }).click();
  await expect(tile(/Plain/).getByRole('img')).toHaveCount(0);
  const plainHeight = (await tile(/Plain/).boundingBox())?.height ?? 0;
  await tabs.getByRole('tab', { name: /^All/ }).click();
  const mixedHeight = (await mixed.boundingBox())?.height ?? 0;
  expect(mixedHeight).toBeLessThanOrEqual(plainHeight + 1);
  await shots(page, 'presetprev', 'mixed');
});
