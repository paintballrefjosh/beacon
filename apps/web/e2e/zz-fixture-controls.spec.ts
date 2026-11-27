import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';

/**
 * Fixture Controls (the old Programmer panel) and the 2D plan: no console buttons, no banner, no
 * quick controls in the plan, a typed intensity that applies on Enter or blur, and no horizontal
 * scrolling at any width. Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server with the real engine on E2E_PORT + 13.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 13;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-fixturecontrols-'));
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

const programmerSchema = z.object({
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const idList = z.array(z.object({ id: z.string() }));

/** The same screenshot in the dark and the light theme (switched on the page itself). */
async function shots(page: Page, name: string, target?: Locator): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    const path = `${SHOTS}/prog-${name}-${value}.png`;
    if (target) await target.screenshot({ path });
    else await page.screenshot({ path });
  }
  await theme('dark');
}

/** The first scrolling ancestor of an element: does it need horizontal scrolling, and what sticks out? */
async function horizontalOverflow(
  region: Locator,
): Promise<{ scroll: number; client: number; wide: string[] }> {
  return region.evaluate((el) => {
    let node: HTMLElement | null = el.parentElement;
    while (node && !['auto', 'scroll'].includes(getComputedStyle(node).overflowY)) {
      node = node.parentElement;
    }
    const limit = node?.getBoundingClientRect().right ?? 0;
    const wide = [...(node?.querySelectorAll<HTMLElement>('*') ?? [])]
      .filter((child) => child.getBoundingClientRect().right > limit + 1)
      .slice(0, 6)
      .map(
        (child) =>
          `${child.tagName.toLowerCase()}[${child.getAttribute('aria-label') ?? child.className}] ` +
          `${Math.round(child.getBoundingClientRect().width)}px`,
      );
    return { scroll: node?.scrollWidth ?? 0, client: node?.clientWidth ?? 0, wide };
  });
}

test('Fixture Controls: no console buttons or banner, typed intensity, no horizontal scroll', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Controls Hall' })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', { name: 'Controls', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  // A moving RGB light so every section (intensity, color, position, beam) is on screen.
  const attributes = ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B', 'Pan', 'Tilt', 'Zoom'];
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'RGB Mover',
    shortName: 'Mover',
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: '7ch',
        footprint: attributes.length,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  };
  await admin.rawCommand('profile.add', profile);
  await admin.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: profile.modes[0]?.id,
    count: 3,
    name: 'Mover {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -3, y: 4, z: 4 },
    spacing: { x: 3, y: 0, z: 0 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const dimmers = () =>
    admin
      .request('GET', '/programmer', { schema: programmerSchema })
      .then((buffer) => fixtures.map((f) => buffer.values[f.id]?.['Dimmer']));
  const all = (value: number) => fixtures.map(() => ({ kind: 'raw', value }));

  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/2d');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  // Select every fixture in the plan.
  const canvas = page.getByLabel('2D plan of the stage');
  await canvas.click({ position: { x: 5, y: 5 } });
  await canvas.press('Control+a');
  await expect(page.getByText('3 fixtures selected')).toBeVisible();

  // The plan has no value controls and no edit-target banner; Fixture Controls has none either.
  await expect(page.getByTestId('plan-quick-controls')).toHaveCount(0);
  await expect(page.getByTestId('edit-target-banner')).toHaveCount(0);
  for (const name of ['Prev', 'Next', 'Highlight', 'Deselect', 'Blind']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  // The 2D page may open on a cuelist tab, which edits its first cue: edit Live here.
  await page.getByRole('tab', { name: /^Live/ }).click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Live');
  // The plan says what it shows: the stage, as nothing else is being edited.
  await expect(page.getByTestId('plan-view-label')).toHaveText('On stage');

  // ---- typed intensity ---------------------------------------------------------------------
  const region = page.getByRole('region', { name: 'Intensity' });
  const field = region.getByRole('textbox', { name: 'Intensity in percent' });
  await expect(field).toBeVisible();
  await expect(field).toHaveValue('');
  // It is part of the quick-level row, at its right edge.
  const row = region.getByRole('group', { name: 'Quick intensity levels' });
  await expect(row.getByRole('textbox', { name: 'Intensity in percent' })).toBeVisible();
  const rowBox = await row.boundingBox();
  const input = await field.boundingBox();
  if (!rowBox || !input) throw new Error('no layout');
  expect(rowBox.x + rowBox.width - (input.x + input.width)).toBeLessThan(2);

  // Typing alone sends nothing; Enter applies, as a level on every selected fixture.
  await field.click();
  await field.fill('65');
  await page.waitForTimeout(300);
  expect((await dimmers()).every((value) => value === undefined)).toBe(true);
  await field.press('Enter');
  await expect.poll(dimmers).toEqual(all(0.65));
  await expect(field).toHaveValue('65');
  // Blur applies too, and a number outside the range is clamped.
  await field.fill('250');
  await field.blur();
  await expect.poll(dimmers).toEqual(all(1));
  await expect(field).toHaveValue('100');
  // Text that is not a number goes back; so does Escape.
  await field.fill('abc');
  await field.press('Enter');
  await expect(field).toHaveValue('100');
  await field.fill('20');
  await field.press('Escape');
  await expect(field).toHaveValue('100');
  expect(await dimmers()).toEqual(all(1));

  // The quick levels still work and the box follows.
  await region.getByRole('button', { name: 'Intensity 50 percent' }).click();
  await expect(field).toHaveValue('50');

  // ---- no horizontal scrolling, narrow and wide -----------------------------------------------
  await expect(page.getByRole('region', { name: 'Position' })).toBeVisible();
  for (const width of [1000, 1366, 1920]) {
    await page.setViewportSize({ width, height: 768 });
    await page.waitForTimeout(300);
    const { scroll, client, wide } = await horizontalOverflow(region);
    expect(client).toBeGreaterThan(0);
    if (width === 1920) {
      // Wide enough for one line: the box sits level with the buttons.
      const full = await region.getByRole('button', { name: 'Intensity full' }).boundingBox();
      const box = await field.boundingBox();
      if (!full || !box) throw new Error('no layout');
      expect(Math.abs(box.y + box.height / 2 - (full.y + full.height / 2))).toBeLessThan(12);
    }
    expect(
      scroll,
      `Fixture Controls scrolls sideways at ${width}px: ${wide.join('; ')}`,
    ).toBeLessThanOrEqual(client);
  }

  // Even a very narrow panel never makes the Intensity card itself scroll sideways.
  await page.setViewportSize({ width: 700, height: 768 });
  await page.waitForTimeout(300);
  const stickingOut = await region.evaluate((card) => {
    const limit = card.getBoundingClientRect().right;
    return [...card.querySelectorAll<HTMLElement>('*')]
      .filter((child) => child.getBoundingClientRect().right > limit + 1)
      .map((child) => child.getAttribute('aria-label') ?? child.className);
  });
  expect(stickingOut).toEqual([]);

  // ---- screenshots ----------------------------------------------------------------------------
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(300);
  const group = page.locator('.dv-groupview').filter({ has: region }).first();
  await shots(page, 'page');
  await shots(page, 'panel', group);
  await shots(page, 'plan', page.locator('.dv-groupview').filter({ has: canvas }).first());
});
