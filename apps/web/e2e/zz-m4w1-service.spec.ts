import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M4-W1: an Operator signs in and lands on the Service panel, runs GO through three cues,
 * and uses Restore House Look. The Restore House Look step is skipped (not failed) when the
 * server does not know the `playback.restoreHouseLook` command yet.
 *
 * Self-contained: it creates its own venue, show and cuelist through the API. The file name
 * sorts after the other specs because it leaves its show open.
 */

const SHOTS = process.env['E2E_SHOTS'];
const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m4w1-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

const playbackSchema = z.object({
  cuelists: z.array(z.object({ name: z.string(), activeCueNumber: z.string().nullable() })),
});

async function seed(): Promise<{ client: BeaconClient; hasHouseCommand: boolean }> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });

  // An earlier spec may have left Show Lock on: start from a known state.
  await client.rawCommand('show.unlock', {}).catch(() => undefined);
  const venue = (await client.rawCommand('venue.create', { name: 'Service Hall' })) as {
    id: string;
  };
  const show = (await client.rawCommand('show.create', {
    name: 'Sunday Morning Show',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const list = (await client.rawCommand('cuelist.create', { name: 'Sunday Morning' })) as {
    id: string;
  };
  const cues: [string, string, string?][] = [
    ['1', 'Welcome', 'Greeter on stage left'],
    ['2', 'Worship', 'Band plays three songs'],
    ['3', 'Message'],
  ];
  for (const [number, name, notes] of cues) {
    await client.rawCommand('cue.create', {
      cuelistId: list.id,
      number,
      name,
      ...(notes ? { notes } : {}),
    });
  }
  const commands = await client.listCommands();
  return { client, hasHouseCommand: commands.some((c) => c.name === 'playback.restoreHouseLook') };
}

test('an Operator lands on Service and runs the service with GO', async ({ page }) => {
  test.setTimeout(120_000);
  const { client, hasHouseCommand } = await seed();
  await page.setViewportSize({ width: 1024, height: 768 });

  await signIn(page, 'Sarah', '2468');

  // Operators land on the Service panel, calm and big, with no editing controls.
  await expect(page.getByRole('heading', { name: /Sunday Morning/ })).toBeVisible();
  const go = page.getByRole('button', { name: 'GO', exact: true });
  await expect(go).toBeEnabled();
  const box = await go.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(100);
  expect(box?.width ?? 0).toBeGreaterThanOrEqual(200);
  await expect(page.getByRole('tab', { name: 'Service' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Record/ })).toHaveCount(0);
  await expect(page.getByText('Not running. Press GO to start.')).toBeVisible();
  await shot(page, 'service-1024-idle');

  // GO through three cues with the big button; the current cue, its notes and the next cue follow.
  const current = page.locator('[data-role="current"]');
  const next = page.locator('[data-role="next"]');
  await go.click();
  await expect(current).toContainText('Welcome');
  await expect(page.locator('[data-role="notes"]')).toHaveText('Greeter on stage left');
  await expect(next).toContainText('Worship');
  await shot(page, 'service-1024-cue1');

  // Space is GO too (the shortcut works wherever focus is not a control).
  await page.getByRole('heading', { name: /Sunday Morning/ }).click();
  await page.keyboard.press('Space');
  await expect(current).toContainText('Worship');
  await expect(page.locator('[data-role="notes"]')).toHaveText('Band plays three songs');

  await go.click();
  await expect(current).toContainText('Message');
  await expect(next).toContainText('End of the cuelist');
  const playback = await client.request('GET', '/playback', { schema: playbackSchema });
  expect(playback.cuelists.find((l) => l.name === 'Sunday Morning')?.activeCueNumber).toBe('3');

  // Back steps back one cue.
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(current).toContainText('Worship');

  // Blackout shows a clear active state and toggles back.
  await page.getByRole('button', { name: 'Blackout', exact: true }).click();
  await expect(page.getByText(/BLACKOUT: all output/)).toBeVisible();
  await shot(page, 'service-1024-blackout');
  await page.getByRole('button', { name: /BLACKOUT ON/ }).click();
  await expect(page.getByText(/BLACKOUT: all output/)).toHaveCount(0);

  // Show Lock is one tap, with a clear state.
  await page.getByRole('button', { name: 'Show Lock off' }).first().click();
  await expect(page.getByRole('button', { name: 'Show Locked' }).first()).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: 'Show Locked' }).first().click();
  await expect(page.getByRole('button', { name: 'Show Lock off' }).first()).toBeVisible();

  // Restore House Look: a tap does nothing, a 1 s hold does it.
  const house = page.getByRole('button', { name: /Restore House Look/ });
  await house.click();
  await expect(page.getByText(/Press and hold for 1 second/)).toBeVisible();
  const still = await client.request('GET', '/playback', { schema: playbackSchema });
  expect(still.cuelists.find((l) => l.name === 'Sunday Morning')?.activeCueNumber).toBe('2');

  if (hasHouseCommand) {
    const hb = await house.boundingBox();
    if (!hb) throw new Error('no house button');
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(1300);
    await page.mouse.up();
    await expect(page.getByText('House look restored.')).toBeVisible();
    await expect
      .poll(async () => {
        const state = await client.request('GET', '/playback', { schema: playbackSchema });
        return state.cuelists.find((l) => l.name === 'Sunday Morning')?.activeCueNumber ?? null;
      })
      .toBeNull();
  } else {
    test.info().annotations.push({
      type: 'skipped',
      description: 'server has no playback.restoreHouseLook yet: hold step skipped',
    });
  }

  // Release All asks first.
  await page.getByRole('button', { name: 'Release all' }).click();
  const dialog = page.getByRole('dialog', { name: 'Release all cuelists?' });
  await expect(dialog).toBeVisible();
  await shot(page, 'service-1024-release-confirm');
  await dialog.getByRole('button', { name: 'Release all' }).click();
  await expect(page.getByText('Not running. Press GO to start.')).toBeVisible();
});

test('the Service panel fits a 10-inch tablet in portrait, in every theme', async ({ page }) => {
  await seed();
  await page.setViewportSize({ width: 768, height: 1024 });
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByRole('heading', { name: /Sunday Morning/ })).toBeVisible();
  const go = page.getByRole('button', { name: 'GO', exact: true });
  await expect(go).toBeEnabled();
  await go.click();
  await expect(page.locator('[data-role="current"]')).toContainText('Welcome');
  // No horizontal scrolling and everything touch sized.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  for (const name of ['GO', 'Back', 'Blackout', 'Release all']) {
    const b = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(b?.height ?? 0).toBeGreaterThanOrEqual(44);
  }
  await shot(page, 'service-tablet-dark');
  for (const theme of ['Dim', 'Light']) {
    await page.getByRole('button', { name: 'Theme' }).click();
    await page.getByRole('menuitemradio', { name: theme }).click();
    await shot(page, `service-tablet-${theme.toLowerCase()}`);
  }
});

test('the user menu has the shortcuts dialog', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'Sarah', '2468');
  await page.getByRole('button', { name: 'Sarah', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Keyboard shortcuts…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('listitem').first()).toBeVisible();
  await shot(page, 'shortcuts-dialog');
  await dialog.getByRole('button', { name: 'Done' }).click();
});
