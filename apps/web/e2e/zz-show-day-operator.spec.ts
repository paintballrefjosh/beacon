import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { seedService } from './m4-seed.js';
import { setTheme } from './menu.js';

/**
 * Show day, the simple Operator view: a volunteer whose layout an Admin locked sees one page with
 * the Service panel and nothing to set up: a big GO and Back, the cue that is on and the next cue
 * (name, number, notes and a small look preview), Blackout and Restore House Look. Space is GO.
 * They cannot edit the show. Screenshots in the dark, dim and light themes when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 16;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-showday-op-'));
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
  await server.services.auth.createUser({
    name: 'Volunteer',
    role: 'operator',
    credential: { kind: 'pin', secret: '1357' },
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
  await page.screenshot({ path: `${SHOTS}/showday-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('a locked Operator runs the service from one calm page', async ({ page }) => {
  test.setTimeout(120_000);
  const { client, fixtureIds } = await seedService(BASE);
  // Cue 2 ("Worship") gets a red and a blue wash, so its look preview has two swatches.
  const cues = await client.request('GET', '/cuelists', {
    query: { include: 'cues' },
    schema: z.array(
      z.object({
        name: z.string(),
        cues: z.array(z.object({ id: z.string(), number: z.string() })),
      }),
    ),
  });
  const worship = cues
    .find((list) => list.name === 'Sunday Morning')
    ?.cues.find((c) => c.number === '2');
  expect(worship).toBeTruthy();
  await client.rawCommand('cue.update', {
    cueId: worship?.id,
    values: {
      [fixtureIds[0] as string]: {
        Dimmer: { kind: 'raw', value: 1 },
        ColorRGB: { kind: 'color', color: { r: 1, g: 0, b: 0 } },
      },
      [fixtureIds[1] as string]: {
        Dimmer: { kind: 'raw', value: 1 },
        ColorRGB: { kind: 'color', color: { r: 0, g: 0, b: 1 } },
      },
    },
  });

  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'Volunteer', '1357');
  await expect(page.getByRole('heading', { name: /Sunday Morning/ })).toBeVisible();

  // Nothing to set up: no page switcher, no Setup or Admin menu, no Add panel, no Layout menu.
  await expect(page.getByRole('tab', { name: 'Patch' })).toHaveCount(0);
  await expect(page.getByRole('menubar').getByRole('menuitem', { name: 'Setup' })).toHaveCount(0);
  await expect(page.getByRole('menubar').getByRole('menuitem', { name: 'Admin' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Add panel' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Layout' })).toHaveCount(0);

  // Big, touch-sized GO and Back.
  const go = page.getByRole('button', { name: 'GO', exact: true });
  await expect(go).toBeEnabled();
  const goBox = await go.boundingBox();
  expect(goBox?.height ?? 0).toBeGreaterThanOrEqual(100);
  expect(goBox?.width ?? 0).toBeGreaterThanOrEqual(200);
  for (const name of ['Back', 'Blackout', 'Release all']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(56);
  }
  await expect(page.getByText('Not running. Press GO to start.')).toBeVisible();
  // Before anything runs, the first cue is the one that comes next.
  await shot(page, 'operator-idle-dark');

  const current = page.locator('[data-role="current"]');
  const next = page.locator('[data-role="next"]');
  await go.click();
  await expect(current).toContainText('Welcome');
  await expect(page.locator('[data-role="notes"]')).toHaveText('Greeter on stage left');

  // The next cue: number, name, its notes and the colors of its look.
  await expect(next).toContainText('Worship');
  await expect(page.locator('[data-role="next-notes"]')).toHaveText('Band plays three songs');
  const swatches = page.locator('[data-role="next-look"] li');
  await expect(swatches).toHaveCount(2);
  await expect(swatches.nth(0)).toHaveAttribute('data-color', '#ff0000');
  await expect(swatches.nth(1)).toHaveAttribute('data-color', '#0000ff');
  await shot(page, 'operator-dark');
  await setTheme(page, 'Dim');
  await shot(page, 'operator-dim');
  await setTheme(page, 'Light');
  await shot(page, 'operator-light');
  await setTheme(page, 'Dark');

  // Space is GO too.
  await page.getByRole('heading', { name: /Sunday Morning/ }).click();
  await page.keyboard.press('Space');
  await expect(current).toContainText('Worship');
  await expect(page.locator('[data-role="next-notes"]')).toHaveCount(0);
  await expect(next).toContainText('Message');

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(current).toContainText('Welcome');

  // Blackout and its way back.
  await page.getByRole('button', { name: 'Blackout', exact: true }).click();
  await expect(page.getByText(/BLACKOUT: all output/)).toBeVisible();
  await page.getByRole('button', { name: /BLACKOUT ON/ }).click();
  await expect(page.getByText(/BLACKOUT: all output/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Restore House Look/ })).toBeVisible();

  // The Volunteer cannot change the show, whatever the screen shows.
  const volunteer = new BeaconClient({ baseUrl: BASE });
  await volunteer.login({ name: 'Volunteer', pin: '1357' });
  await expect(
    volunteer.rawCommand('cue.update', { cueId: worship?.id, name: 'Hacked' }),
  ).rejects.toThrow();
  await expect(volunteer.rawCommand('snapshot.create', {})).rejects.toThrow();
});
