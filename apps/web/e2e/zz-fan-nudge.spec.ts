import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';

/**
 * Fan and nudging (SPEC §10.2): spread intensity, pan and color across a selection from the
 * fixture right-click menu and from Fixture Controls (one command, one undo step in a cue), and
 * nudge a fader with the mouse wheel and the arrow keys (Shift fine, Ctrl coarse; the wheel only
 * acts on a focused fader, and a burst is one undo step in a cue). Screenshots of the Fan dialog
 * (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 31. Four moving RGB lights stand in a row on the plan;
 * fixture 1 is on the right and fixture 2 on the left, so a box select gives 2, 4, 3, 1.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 31;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-fan-'));
  const server = createServer({ dataDir, host: '127.0.0.1', port: PORT, logLevel: 'warn' });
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
test.describe.configure({ mode: 'serial' });

/** The same screenshot in the dark and the light theme (switched on the page, dialog stays open). */
async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    await page.screenshot({ path: `${SHOTS}/fan-${name}-${value}.png` });
  }
  await theme('dark');
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag a panel's tab onto the edge of another panel's group to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error(`cannot split ${tab} from ${target}`);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

/** Where world meters are on the screen, from the view the plan publishes on its canvas. */
async function screenOf(canvas: Locator) {
  let last = '';
  for (let i = 0; i < 40; i++) {
    const now = `${await canvas.getAttribute('data-view')}|${JSON.stringify(await canvas.boundingBox())}`;
    if (now === last) break;
    last = now;
    await canvas.page().waitForTimeout(150);
  }
  const view = await canvas.getAttribute('data-view');
  const box = await canvas.boundingBox();
  if (!view || !box) throw new Error('the plan has not drawn yet');
  const [vx, vy, scale] = view.split(',').map(Number) as [number, number, number];
  return (x: number, y: number) => ({ x: box.x + vx + x * scale, y: box.y + vy - y * scale });
}

const raw = (value: number) => ({ kind: 'raw', value });

const idList = z.array(z.object({ id: z.string() }));
const values = z.record(z.string(), z.record(z.string(), z.unknown()));
const cuelistSchema = z.object({
  id: z.string(),
  cues: z.array(z.object({ id: z.string(), number: z.string(), values })),
});
const programmerSchema = z.object({ selection: z.array(z.string()), values });

interface Rig {
  admin: BeaconClient;
  /** Fixtures 1..4 by number. On the plan, left to right: 2, 4, 3, 1. */
  f1: string;
  f2: string;
  f3: string;
  f4: string;
  listId: string;
}

let rig: Rig;

test.beforeAll(async () => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Fan Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Fan', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const attributes = ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B', 'Pan', 'Tilt', 'Zoom'];
  const profile = {
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model: 'RGB Mover',
    shortName: 'Mover',
    source: 'user',
    physical: { panRangeDeg: 540, tiltRangeDeg: 270 },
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
  for (const [index, x] of [3, -3, 1, -1].entries()) {
    await admin.rawCommand('fixture.add', {
      profileId: profile.id,
      modeId: profile.modes[0]?.id,
      count: 1,
      name: `Mover ${index + 1}`,
      universe: 1,
      startAddress: 1 + index * attributes.length,
      position: { x, y: 4, z: 4 },
    });
  }
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const [f1, f2, f3, f4] = fixtures.map((f) => f.id) as [string, string, string, string];
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  // Cue 1 holds a dimmer on every fixture; cue 2 only on fixture 2.
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '1',
    name: 'Intro',
    values: {
      [f1]: { Dimmer: raw(0.5) },
      [f2]: { Dimmer: raw(0.5) },
      [f3]: { Dimmer: raw(0.5) },
      [f4]: { Dimmer: raw(0.5) },
    },
  });
  await admin.rawCommand('cue.create', {
    cuelistId: list.id,
    number: '2',
    name: 'Song',
    values: { [f2]: { Dimmer: raw(0.3) } },
  });
  rig = { admin, f1, f2, f3, f4, listId: list.id };
});

const cueOf = async (number: string) => {
  const current = await rig.admin.request('GET', `/cuelists/${rig.listId}`, {
    schema: cuelistSchema,
  });
  const cue = current.cues.find((c) => c.number === number);
  if (!cue) throw new Error(`no cue ${number}`);
  return cue;
};
const programmer = () => rig.admin.request('GET', '/programmer', { schema: programmerSchema });
const rawOf = (value: unknown): number => (value as { value: number }).value;

async function signIn(page: Page): Promise<void> {
  await rig.admin.rawCommand('selection.clear', {});
  await rig.admin.rawCommand('programmer.clear', {});
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
}

/** The 2D plan, the Cuelists panel and Fixture Controls; returns the plan canvas. */
async function openWorkspace(page: Page): Promise<Locator> {
  await signIn(page);
  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cuelists/);
  await addPanel(page, /^Fixture Controls/);
  await split(page, 'Worship Set', '2D Plan', 'right');
  await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
  await dockTab(page, '2D Plan').first().click();
  await cuelistTab(page, 'Worship Set').click();
  const canvas = page.getByTestId('plan-canvas');
  await expect(canvas).toHaveAttribute('data-view', /.+/);
  return canvas;
}

const row = (page: Page, n: string) => page.locator(`[role="row"][data-number="${n}"]`);
const menuOf = (page: Page) => page.getByRole('menu', { name: 'Fixtures' });
const menuItem = (page: Page, name: RegExp | string) =>
  menuOf(page).getByRole('menuitem', { name });

/** Select fixtures by Shift-dragging a box around the whole row: left to right is 2, 4, 3, 1. */
async function boxSelectAll(page: Page, canvas: Locator): Promise<void> {
  const at = await screenOf(canvas);
  await canvas.click({ position: { x: 5, y: 5 } });
  const a = at(-4.5, 5.5);
  const b = at(4.5, 2.5);
  await page.keyboard.down('Shift');
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 6 });
  await page.mouse.move(b.x, b.y, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(page.getByText('4 selected').first()).toBeVisible();
  await expect
    .poll(async () => (await programmer()).selection)
    .toEqual([rig.f2, rig.f4, rig.f3, rig.f1]);
}

async function rightClickFixture(page: Page, canvas: Locator, x: number): Promise<void> {
  const at = await screenOf(canvas);
  const p = at(x, 4);
  await page.mouse.click(p.x, p.y, { button: 'right' });
}

const fanDialog = (page: Page) => page.getByRole('dialog', { name: 'Fan' });
const previewOf = (page: Page) => fanDialog(page).getByTestId('fan-preview').getByRole('listitem');

test('Fan intensity from the right-click menu follows the box-select order, in Live', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  // A cuelist tab edits its first cue; this test is about Live.
  await cuelistTab(page, 'Live').click();
  await boxSelectAll(page, canvas);
  await rightClickFixture(page, canvas, 1);
  await menuItem(page, /^Fan/).click();
  const dialog = fanDialog(page);
  await expect(dialog).toBeVisible();
  // Intensity, linear, 0 to 100 percent, in the order of the selection (2, 4, 3, 1).
  await expect(previewOf(page)).toHaveText([
    '2 · Mover 20%',
    '4 · Mover 433.3%',
    '3 · Mover 366.7%',
    '1 · Mover 1100%',
  ]);
  await shots(page, 'dialog');
  await dialog.getByRole('radio', { name: /From center/ }).check();
  await expect(previewOf(page)).toHaveText([
    '2 · Mover 2100%',
    '4 · Mover 433.3%',
    '3 · Mover 333.3%',
    '1 · Mover 1100%',
  ]);
  await shots(page, 'dialog-center');
  await dialog.getByRole('radio', { name: /Linear/ }).check();
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText(/Fanned intensity across 4 fixtures in Live/)).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect.poll(async () => (await programmer()).values[rig.f1]?.['Dimmer']).toEqual(raw(1));
  const held = (await programmer()).values;
  expect(rawOf(held[rig.f2]?.['Dimmer'])).toBeCloseTo(0, 9);
  expect(rawOf(held[rig.f4]?.['Dimmer'])).toBeCloseTo(1 / 3, 9);
  expect(rawOf(held[rig.f3]?.['Dimmer'])).toBeCloseTo(2 / 3, 9);
});

test('Fan pan in degrees and color, from the Fixture Controls button', async ({ page }) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await cuelistTab(page, 'Live').click();
  await boxSelectAll(page, canvas);
  const fixtureControls = page.getByRole('button', { name: 'Fan…' });
  await fixtureControls.click();
  const dialog = fanDialog(page);
  await dialog.getByRole('combobox').selectOption('Pan');
  // 540 degrees of travel: the default is -90 to 90 degrees from the center.
  await expect(previewOf(page).first()).toContainText('-90°');
  await dialog.getByRole('spinbutton', { name: 'From value (°)' }).fill('-45');
  await dialog.getByRole('spinbutton', { name: 'To value (°)' }).fill('45');
  await expect(previewOf(page).last()).toContainText('45°');
  await shots(page, 'dialog-pan');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText(/Fanned pan across 4 fixtures in Live/)).toBeVisible();
  await expect
    .poll(async () => (await programmer()).values[rig.f2]?.['Pan'])
    .toEqual(raw(0.5 - 45 / 540));
  const held = (await programmer()).values;
  expect(rawOf(held[rig.f1]?.['Pan'])).toBeCloseTo(0.5 + 45 / 540, 9);
  expect(rawOf(held[rig.f4]?.['Pan'])).toBeCloseTo(0.5 - 15 / 540, 9);

  // Color from center: red in the middle, blue at both ends.
  await fixtureControls.click();
  await dialog.getByRole('combobox').selectOption('Color');
  await dialog.getByRole('radio', { name: /From center/ }).check();
  await dialog.getByRole('textbox', { name: 'From color (hex)' }).fill('#ff0000');
  await dialog.getByRole('textbox', { name: 'To color (hex)' }).fill('#0000ff');
  await shots(page, 'dialog-color');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText(/Fanned color across 4 fixtures in Live/)).toBeVisible();
  // Stored as each fixture's channel values (SPEC §4.5).
  await expect
    .poll(async () => (await programmer()).values[rig.f2]?.['ColorAdd_B'])
    .toEqual(raw(1));
  const channel = async (id: string, attribute: string) =>
    rawOf((await programmer()).values[id]?.[attribute]);
  expect(await channel(rig.f2, 'ColorAdd_R')).toBeCloseTo(0, 9);
  expect(await channel(rig.f1, 'ColorAdd_B')).toBeCloseTo(1, 9);
  // The two middle fixtures are a third of the way from red to blue.
  expect(await channel(rig.f4, 'ColorAdd_R')).toBeCloseTo(2 / 3, 9);
  expect(await channel(rig.f3, 'ColorAdd_B')).toBeCloseTo(1 / 3, 9);
});

test('Fan into a cue is one undo step', async ({ page }) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await boxSelectAll(page, canvas);
  await row(page, '1').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 1');
  await page.waitForTimeout(300);

  await rightClickFixture(page, canvas, 1);
  await menuItem(page, /^Fan/).click();
  const dialog = fanDialog(page);
  await expect(dialog).toContainText('Cue 1');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(page.getByText(/Fanned intensity across 4 fixtures in Cue 1/)).toBeVisible();
  await expect.poll(async () => (await cueOf('1')).values[rig.f2]?.['Dimmer']).toEqual(raw(0));
  expect((await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(1));
  // Live was not touched.
  expect((await programmer()).values[rig.f1]).toBeUndefined();

  // One Ctrl+Z puts all four back.
  await row(page, '1').getByRole('gridcell').first().click();
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await cueOf('1')).values[rig.f1]?.['Dimmer']).toEqual(raw(0.5));
  for (const id of [rig.f2, rig.f3, rig.f4]) {
    expect((await cueOf('1')).values[id]?.['Dimmer']).toEqual(raw(0.5));
  }
});

test('the arrow keys and the wheel nudge a focused fader; Shift is fine, Ctrl is coarse', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  await cuelistTab(page, 'Live').click();
  await boxSelectAll(page, canvas);
  await expect(page.getByTestId('edits-to')).toHaveText('→ Live');
  const fader = page.getByRole('slider', { name: 'Intensity' });
  await fader.scrollIntoViewIfNeeded();
  const level = async (): Promise<number[]> => {
    const held = (await programmer()).values;
    return [rig.f1, rig.f2, rig.f3, rig.f4].map((id) => {
      const value = held[id]?.['Dimmer'];
      return value ? rawOf(value) : -1;
    });
  };
  const allAt = async (expected: number) => {
    await expect
      .poll(async () => (await level()).every((v) => Math.abs(v - expected) < 1e-9))
      .toBe(true);
  };

  // Keys: click the fader to focus it, then Up x3 = +3 %, Shift+Up = +0.1 %, Ctrl+Up = +10 %.
  await fader.focus();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await allAt(0.03);
  await expect(fader).toHaveAttribute('aria-valuenow', '3');
  await page.keyboard.press('Shift+ArrowUp');
  await allAt(0.031);
  await expect(fader).toHaveAttribute('aria-valuenow', '3.1');
  await page.keyboard.press('Control+ArrowUp');
  await allAt(0.131);
  await page.keyboard.press('ArrowDown');
  await allAt(0.121);

  // The wheel over the focused fader: up is more, and the page does not scroll.
  const box = await fader.boundingBox();
  if (!box) throw new Error('no fader');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -100);
  await allAt(0.131);
  await page.mouse.wheel(0, 100);
  await page.mouse.wheel(0, 100);
  await allAt(0.111);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Shift');
  await allAt(0.112);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await allAt(0.212);

  // A fader that is only under the pointer leaves the wheel alone: click elsewhere first.
  await page.getByTestId('edits-to').click();
  await expect(fader).not.toBeFocused();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(400);
  await allAt(0.212);
  await expect(fader).toHaveAttribute('aria-valuenow', '21.2');
});

test('a burst of nudges in a cue is one undo step', async ({ page }) => {
  test.setTimeout(120_000);
  const canvas = await openWorkspace(page);
  // Fixture 2 alone, edited in cue 2 (its dimmer is 0.3 there).
  const at = await screenOf(canvas);
  const p = at(-3, 4);
  await page.mouse.click(p.x, p.y);
  await expect(page.getByText('1 selected').first()).toBeVisible();
  await row(page, '2').getByRole('gridcell').first().click();
  await expect(page.getByTestId('edits-to')).toHaveText('→ Cue 2');
  await page.waitForTimeout(300);

  const fader = page.getByRole('slider', { name: 'Intensity' });
  await fader.scrollIntoViewIfNeeded();
  await expect(fader).toHaveAttribute('aria-valuenow', '30');
  await fader.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowUp');
  const box = await fader.boundingBox();
  if (!box) throw new Error('no fader');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -100);
  await page.mouse.wheel(0, -100);
  await expect
    .poll(async () => rawOf((await cueOf('2')).values[rig.f2]?.['Dimmer']))
    .toBeCloseTo(0.37, 9);

  // Seven nudges, one Ctrl+Z.
  await row(page, '2').getByRole('gridcell').first().click();
  await page.keyboard.press('Control+z');
  await expect
    .poll(async () => rawOf((await cueOf('2')).values[rig.f2]?.['Dimmer']))
    .toBeCloseTo(0.3, 9);
});
