import { mkdirSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dmx, seedService } from './m4-seed.js';
import { openSettings, closeSettings, pickMenuItem, settingsWindow } from './menu.js';

/**
 * Limits (docs/design/limits.md): an admin limits two lights to 80 %, sees and fixes what is
 * already past it, and an Editor is held at the limit, on the phone remote too, with a message
 * that says why. Runs against the real server and engine.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PERCENT_80 = 204;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/limits-${name}.png` });
}

async function signIn(page: Page, name: string, path = '/'): Promise<void> {
  await page.goto(path);
  await page.getByLabel('Name').fill(name);
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('limit two lights, fix what is past it, and hold an editor at it', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const { client, fixtureIds, cuelistId } = await seedService();
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('cuelist.release', { cuelistId }).catch(() => undefined);
  const editor = `Editor ${Date.now() % 100_000}`;
  await client.rawCommand('user.create', { name: editor, role: 'programmer', pin: '1234' });
  await client.rawCommand('preset.record', {
    name: 'All full',
    category: 'Intensity',
    scope: 'show',
    values: {
      byFixture: Object.fromEntries(
        fixtureIds.map((id) => [id, { Dimmer: { kind: 'raw', value: 1 } }]),
      ),
    },
  });

  // The admin adds the limit.
  await signIn(page, 'Admin');
  await openSettings(page, 'Admin', 'Limits');
  await page.getByRole('button', { name: 'Add a limit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a limit' });
  await dialog.getByLabel('Name', { exact: true }).fill('House lights');
  await dialog.getByLabel('Why (optional)').fill('They stay readable.');
  await dialog.getByRole('checkbox', { name: '1 Dim 1' }).check();
  await dialog.getByRole('checkbox', { name: '2 Dim 2' }).check();
  await dialog.getByLabel('Highest %').fill('80');
  // Two cues and the preset, two lights each.
  await expect(dialog.getByTestId('limit-preview')).toContainText('6 values');
  await shot(page, 'rule');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Leave for later' }).click();
  await expect(settingsWindow(page).getByText('at most 80%')).toBeVisible();
  await shot(page, 'settings');
  await closeSettings(page);

  // Compliance lists them; fix one cue.
  await pickMenuItem(page, 'Admin', 'Compliance');
  await expect(page).toHaveURL(/#\/compliance$/);
  const list = page.getByTestId('compliance');
  await expect(list.getByRole('listitem')).toHaveCount(3);
  await shot(page, 'compliance');
  await list.getByRole('button', { name: /^Fix Cue 1 / }).click();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list.getByRole('button', { name: /^Fix Cue 2 / })).toBeInViewport();
  await shot(page, 'compliance-phone');

  // The editor, on a phone: Full is held at 80 % on a limited light only.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phone = await context.newPage();
  await signIn(phone, editor, '/remote');
  await expect(phone.getByRole('tab', { name: 'Focus' })).toBeVisible();
  await phone.getByRole('button', { name: 'Next fixture' }).click();
  await expect(phone.getByTestId('remote-fixture')).toContainText('Fixture 1');
  await phone.getByRole('button', { name: 'Full', exact: true }).click();
  await expect(phone.getByText(/Held 1 light at 80%.*They stay readable/)).toBeVisible();
  await expect(phone.locator('[data-limit="max"]')).toBeVisible();
  await expect.poll(async () => (await dmx(client))[0]).toBe(PERCENT_80);
  // The slider goes back to what the light is held at.
  await expect(phone.getByRole('slider', { name: 'Intensity', exact: true })).toHaveAttribute(
    'aria-valuenow',
    '80',
  );
  await shot(phone, 'phone-held');

  // A preset past the limit: held, unlinked, and the message says so.
  await phone.getByRole('tab', { name: 'Presets' }).click();
  await phone.getByRole('button', { name: /All full/ }).click();
  await expect(
    phone.getByText(/1 light was unlinked from All full because of the limit "House lights"/),
  ).toBeVisible();
  expect((await dmx(client))[0]).toBe(PERCENT_80);
  await shot(phone, 'phone-unlinked');
  await context.close();

  // The Admin role is not held.
  await client.rawCommand('programmer.setValues', {
    values: { [fixtureIds[0] as string]: { Dimmer: { kind: 'raw', value: 1 } } },
  });
  await expect.poll(async () => (await dmx(client))[0]).toBe(255);
  await client.rawCommand('programmer.clear', {});

  // It is listed for other admins, and in the Audit Log.
  await page.setViewportSize({ width: 1280, height: 800 });
  await list.getByLabel('Show fixture').selectOption({ label: '1 Dim 1' });
  await expect(list.getByRole('listitem').first()).toBeVisible();
  await shot(page, 'compliance-filtered');
  await expect(async () => {
    await list.getByRole('tab', { name: 'Past a limit' }).click();
    await list.getByRole('tab', { name: 'Done by admins' }).click();
    await expect(
      list.getByRole('listitem').filter({ hasText: 'House lights: Dimmer at 100%, allowed 80%' }),
    ).not.toHaveCount(0, { timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  await shot(page, 'compliance-activity');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, 'compliance-activity-phone');
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSettings(page, 'Admin', 'Audit log');
  await page.getByLabel('Limits', { exact: true }).selectOption('held');
  const row = page.getByTestId('audit-row').filter({ hasText: 'House lights: held' }).first();
  await row.click();
  await expect(page.getByTestId('audit-limits')).toContainText('Dimmer at 100%, allowed 80%');
  await shot(page, 'audit');
  await closeSettings(page);
});

test('presets only, approved presets and an accepted exception', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const { client, fixtureIds, cuelistId } = await seedService();
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('cuelist.release', { cuelistId }).catch(() => undefined);
  const editor = `Presets ${Date.now() % 100_000}`;
  await client.rawCommand('user.create', { name: editor, role: 'programmer', pin: '1234' });
  const values = (level: number) => ({
    byFixture: Object.fromEntries(
      fixtureIds.map((id) => [id, { Dimmer: { kind: 'raw', value: level } }]),
    ),
  });
  await client.rawCommand('preset.record', {
    name: 'Worship',
    category: 'Intensity',
    scope: 'show',
    values: values(1),
  });

  // Limits on the first light: presets only, and at most 80 % unless the preset is approved.
  const applyTo = { fixtureIds: [fixtureIds[0]] };
  await client.rawCommand('limit.create', {
    rule: {
      name: 'Presets please',
      mode: 'restrict',
      applyTo,
      attributes: 'Intensity',
      constraint: { kind: 'presetsOnly' },
    },
  });
  await client.rawCommand('limit.create', {
    rule: {
      name: 'Not too bright',
      mode: 'restrict',
      applyTo,
      attributes: 'Intensity',
      constraint: { kind: 'range', max: 0.8 },
      approvedPresetsMayExceed: true,
    },
  });

  // Approve the preset from the Compliance page.
  await signIn(page, 'Admin');
  await pickMenuItem(page, 'Admin', 'Compliance');
  const list = page.getByTestId('compliance');
  await shot(page, 'compliance-kinds');
  await list.getByRole('button', { name: 'Approve the preset of Preset Worship' }).click();
  await expect(list.getByText('Preset Worship')).toHaveCount(0);

  // Accept a cue as it is.
  const accept = list.getByRole('button', { name: /^Accept Cue 1 / }).first();
  await accept.click();
  await page.getByLabel('Note (optional)').fill('Christmas Eve');
  await page.getByRole('dialog').getByRole('button', { name: 'Accept' }).click();
  await expect(list.getByRole('region', { name: 'Accepted' })).toContainText('Christmas Eve');
  await shot(page, 'accepted');

  // The marks in the cue sheet, and the rule editor for colors.
  await page.goto('/#/');
  await expect(page.locator('[data-mark="limit"]').first()).toBeVisible();
  await shot(page, 'marks');
  await openSettings(page, 'Admin', 'Limits');
  await page.getByRole('button', { name: 'Add a limit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a limit' });
  await dialog.getByLabel('Name', { exact: true }).fill('Cross stays warm');
  await dialog.getByLabel('Kind of limit').selectOption('colors');
  await dialog.getByRole('button', { name: 'Add Warm white' }).click();
  await dialog.getByRole('button', { name: 'Add Amber' }).click();
  await dialog.getByText('Allowed colors').scrollIntoViewIfNeeded();
  await shot(page, 'rule-colors');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await closeSettings(page);

  // On the phone the slider is off for that light and says why; the approved preset is at 100 %.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const phone = await context.newPage();
  await signIn(phone, editor, '/remote');
  await phone.getByRole('button', { name: 'Next fixture' }).click();
  await expect(phone.getByTestId('remote-fixture')).toContainText('Fixture 1');
  await expect(phone.getByText(/Only presets can set this.*Presets please/)).toBeVisible();
  await expect(phone.getByRole('button', { name: 'Full', exact: true })).toBeDisabled();
  await shot(phone, 'phone-presets-only');
  await phone.getByRole('tab', { name: 'Presets' }).click();
  await phone.getByRole('button', { name: /Worship/ }).click();
  await expect.poll(async () => (await dmx(client))[0]).toBe(255);
  await shot(phone, 'phone-approved');
  await context.close();
  await client.rawCommand('programmer.clear', {});
});

test('effects, forbidden colors, the open count and the printed list', async ({ page }) => {
  test.setTimeout(120_000);
  const { client, fixtureIds, cuelistId } = await seedService();
  // This server's dimmers have no color, so the effects here are about intensity.
  const pulse = (mode: string, size: number) => ({
    id: crypto.randomUUID(),
    name: 'Pulse',
    kind: 'waveform',
    waveform: 'sine',
    mode,
    attributes: 'Intensity',
    rate: { mode: 'hz', hz: 1 },
    offset: 0,
    size,
    targets: { fixtureIds: [fixtureIds[1]] },
  });
  await client.rawCommand('limit.create', {
    rule: {
      name: 'Calm house',
      mode: 'restrict',
      applyTo: { fixtureIds: [fixtureIds[1]] },
      attributes: 'Intensity',
      constraint: { kind: 'range', max: 0.7 },
    },
  });
  await client.rawCommand('cue.create', {
    cuelistId,
    mode: 'blocked',
    name: 'Pulsing',
    values: { [fixtureIds[1] as string]: { Dimmer: { kind: 'raw', value: 0.6 } } },
    effects: [pulse('relative', 0.4)],
  });
  await signIn(page, 'Admin');
  await page.getByRole('menuitem', { name: 'Admin', exact: true }).click();
  await expect(page.getByTestId('compliance-count')).toBeVisible();
  await shot(page, 'menu-count');
  await page.keyboard.press('Escape');
  await pickMenuItem(page, 'Admin', 'Compliance');
  const list = page.getByTestId('compliance');
  const calm = list.getByRole('region', { name: 'Calm house' });
  const row = calm.getByRole('listitem').filter({ hasText: 'Pulsing' });
  await expect(row).toContainText('Effect Pulse at 40%–80%, allowed 70%');

  // On paper there is only the list.
  await page.evaluate(() => {
    window.print = () => undefined;
  });
  await list.getByRole('button', { name: 'Print' }).click();
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('compliance-print')).toBeVisible();
  await expect(page.getByTestId('compliance')).toBeHidden();
  await shot(page, 'print');
  await page.emulateMedia({ media: null });
  await page.evaluate(() => void window.dispatchEvent(new Event('afterprint')));
  await expect(page.getByTestId('compliance-print')).toHaveCount(0);

  // Fix makes the swing smaller.
  await row.getByRole('button', { name: /^Fix / }).click();
  await expect(row).toHaveCount(0);

  await openSettings(page, 'Admin', 'Limits');
  await page.getByRole('button', { name: 'Add a limit' }).click();
  const dialog = page.getByRole('dialog', { name: 'Add a limit' });
  await dialog.getByLabel('Name', { exact: true }).fill('No red on the cross');
  await dialog.getByLabel('Kind of limit').selectOption('notColors');
  await dialog.getByRole('button', { name: 'Add Red' }).click();
  await shot(page, 'rule-never');
  await dialog.getByRole('checkbox', { name: /1$/ }).first().check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/never Red/)).toBeVisible();
  await closeSettings(page);
});
