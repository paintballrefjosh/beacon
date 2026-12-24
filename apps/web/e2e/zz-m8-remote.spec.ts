import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { dmx, seedService } from './m4-seed.js';

/**
 * M8-A4: the phone remote at `/remote` on a phone-sized screen. Sign in with the PIN pad, pick
 * fixture 2 on the number keypad, set intensity, toggle highlight and check the programmer
 * buffer through the API and the DMX output. Self-contained: it seeds its own show (the four
 * dimmers of `m4-seed.ts`, DMX addresses 1 to 4). The name sorts it last, after the specs that
 * leave their own shows open.
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m8-remote-${name}.png` });
}

const bufferSchema = z.object({
  selection: z.array(z.string()),
  highlight: z.boolean(),
  mode: z.enum(['live', 'blind']),
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});

async function signInRemote(page: Page): Promise<void> {
  await page.goto('/remote');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Focus' })).toBeVisible();
}

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test('focus a fixture from a phone: pick by number, intensity, highlight', async ({
  page,
  request,
}) => {
  test.setTimeout(120_000);
  const { client } = await seedService();
  // A clean programmer: earlier specs may have left a selection behind.
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('selection.clear', {});
  const buffer = () =>
    client.request('GET', '/programmer', { schema: bufferSchema }).then((value) => value);
  const fixtures = (await client.request('GET', '/fixtures', {
    schema: z.array(z.object({ id: z.string(), number: z.number() })),
  })) as { id: string; number: number }[];
  const fixture2 = fixtures.find((fixture) => fixture.number === 2);
  expect(fixture2).toBeDefined();

  // The page and the installable-app bits are served.
  expect((await request.get('/remote.webmanifest')).ok()).toBe(true);

  await page.goto('/remote');
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await shot(page, 'phone-login');
  await signInRemote(page);
  expect(await page.locator('meta[name="theme-color"]').count()).toBe(1);
  expect(await page.locator('link[rel="manifest"]').count()).toBe(1);

  // No horizontal scrolling on a phone, and the controls are thumb-sized.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.getByTestId('remote-fixture')).toContainText('No fixture selected');
  await shot(page, 'phone-keypad');

  // Fixture 2 by number.
  for (const digit of '2') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Select fixture' }).click();
  await expect(page.getByTestId('remote-fixture')).toContainText('Fixture 2');
  await expect.poll(async () => (await buffer()).selection).toEqual([fixture2?.id]);
  for (const name of ['Next fixture', 'Previous fixture', 'Highlight', 'Flash', 'Full']) {
    const box = await page.getByRole('button', { name, exact: true }).boundingBox();
    expect(box?.height ?? 0, name).toBeGreaterThanOrEqual(48);
    expect(box?.width ?? 0, name).toBeGreaterThanOrEqual(48);
  }

  // Intensity: Full goes to the output (fixture 2 is DMX address 2).
  await page.getByRole('button', { name: 'Full', exact: true }).click();
  await expect.poll(async () => (await dmx(client))[1]).toBe(255);
  expect((await dmx(client))[0]).toBe(0);
  const held = (await buffer()).values[fixture2?.id ?? ''];
  expect(held?.['Dimmer']).toEqual({ kind: 'raw', value: 1 });
  await shot(page, 'phone-focus-dark');

  // Drag the fader to about half.
  const fader = page.getByRole('slider', { name: 'Intensity', exact: true });
  const box = await fader.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + box.height * 0.1);
    await page.mouse.down();
    await page.mouse.move(x, box.y + box.height * 0.3, { steps: 6 });
    await page.mouse.move(x, box.y + box.height * 0.5, { steps: 6 });
    await page.mouse.up();
  }
  await expect
    .poll(async () => {
      const value = (await buffer()).values[fixture2?.id ?? '']?.['Dimmer'] as
        { value: number } | undefined;
      return value?.value ?? -1;
    })
    .toBeGreaterThan(0.4);
  const dragged = (await dmx(client))[1] ?? 0;
  expect(dragged).toBeGreaterThan(90);
  expect(dragged).toBeLessThan(180);

  // Highlight on and off, seen in the programmer buffer.
  const highlight = page.getByRole('button', { name: 'Highlight', exact: true });
  await highlight.click();
  await expect(highlight).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(async () => (await buffer()).highlight).toBe(true);
  await highlight.click();
  await expect.poll(async () => (await buffer()).highlight).toBe(false);

  // Next fixture moves the selection to fixture 3.
  await page.getByRole('button', { name: 'Next fixture' }).click();
  await expect(page.getByTestId('remote-fixture')).toContainText('Fixture 3');
  await expect.poll(async () => (await buffer()).selection.length).toBe(1);

  // Release hands everything back: no values, no selection, output back to the show.
  await page.getByRole('button', { name: 'Release', exact: true }).click();
  await expect.poll(async () => (await buffer()).selection).toEqual([]);
  expect(Object.keys((await buffer()).values)).toHaveLength(0);
  await expect.poll(async () => (await dmx(client))[1]).not.toBe(255);
  await expect(page.getByTestId('remote-fixture')).toContainText('No fixture selected');
});

test('the remote in landscape, a tablet and the light theme', async ({ page }) => {
  test.setTimeout(120_000);
  const { client } = await seedService();
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('selection.clear', {});
  await signInRemote(page);
  await page.getByRole('button', { name: 'Next fixture' }).click();
  await expect(page.getByTestId('remote-fixture')).toContainText('Fixture 1');
  await page.getByRole('button', { name: '50%', exact: true }).click();
  await expect(page.getByRole('slider', { name: 'Intensity' })).toHaveAttribute(
    'aria-valuenow',
    '50',
  );

  await page.setViewportSize({ width: 844, height: 390 });
  await shot(page, 'phone-landscape-dark');
  await page.setViewportSize({ width: 820, height: 1180 });
  await shot(page, 'tablet-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'light';
  });
  await shot(page, 'phone-focus-light');
  await page.setViewportSize({ width: 820, height: 1180 });
  await shot(page, 'tablet-light');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('tab', { name: 'Playback' }).click();
  await expect(page.getByRole('button', { name: 'GO', exact: true })).toBeVisible();
  await shot(page, 'phone-playback-light');
  await page.evaluate(() => {
    document.documentElement.dataset['theme'] = 'dark';
  });
  await shot(page, 'phone-playback-dark');
  await page.getByRole('tab', { name: 'Focus' }).click();
  await page.getByRole('button', { name: 'Release', exact: true }).click();
});

test('presets from a phone: pick lights, tap a preset, clear', async ({ page }) => {
  test.setTimeout(120_000);
  const { client } = await seedService();
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('selection.clear', {});
  const fixtures = await client.request('GET', '/fixtures', {
    schema: z.array(z.object({ id: z.string(), number: z.number() })),
  });
  for (const [name, level] of [
    ['Full', 1],
    ['House half', 0.5],
    ['A long preset name for the walk-in look', 0.2],
  ] as const) {
    await client.rawCommand('preset.record', {
      name,
      category: 'Intensity',
      scope: 'show',
      values: {
        byFixture: Object.fromEntries(
          fixtures.map((f) => [f.id, { Dimmer: { kind: 'raw', value: level } }]),
        ),
      },
    });
  }
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('selection.clear', {});

  await signInRemote(page);
  await page.getByRole('tab', { name: 'Presets' }).click();
  const full = page.getByRole('button', { name: 'Full', exact: true });
  await expect(full).toBeDisabled();
  await shot(page, 'phone-presets-none');
  await page.getByRole('button', { name: 'All', exact: true }).click();
  await full.click();
  await expect.poll(async () => (await dmx(client)).slice(0, 4)).toEqual([255, 255, 255, 255]);
  await expect(page.getByRole('button', { name: 'Full (in use)' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await shot(page, 'phone-presets-dark');
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect.poll(async () => (await dmx(client))[0]).toBe(0);
  await expect(full).toBeVisible();

  // Favorites: a tap stars and applies nothing; after a reload the tab opens on them.
  await page.getByRole('button', { name: 'Choose favorites' }).click();
  await page.getByRole('button', { name: 'House half' }).click();
  await full.click();
  await shot(page, 'phone-presets-choose');
  await page.getByRole('button', { name: 'Done' }).click();
  expect((await dmx(client))[0]).toBe(0);
  await page.reload();
  await page.getByRole('tab', { name: 'Presets' }).click();
  const favorites = page.getByRole('group', { name: 'Favorites' });
  await expect(favorites.getByRole('button')).toHaveText([/House half/, /Full/]);
  await shot(page, 'phone-presets-favorites');
  await favorites.getByRole('button', { name: 'Full' }).click();
  await expect.poll(async () => (await dmx(client))[0]).toBe(255);
  await client.rawCommand('programmer.clear', {});
});

test('an Operator on the remote gets the "ask an admin" message on Focus', async ({ page }) => {
  await seedService();
  await page.goto('/remote');
  await page.getByLabel('Name').fill('Sarah');
  for (const digit of '2468') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'GO', exact: true })).toBeVisible();
  await page.getByRole('tab', { name: 'Focus' }).click();
  await expect(page.getByTestId('remote-no-access')).toContainText('Ask an admin for edit access');
  await shot(page, 'phone-operator-no-access');
});
