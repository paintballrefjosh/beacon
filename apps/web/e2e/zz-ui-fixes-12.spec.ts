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
 * UI fixes 12: the Groups and Presets tile menus (no Edit tiles button; Edit, Duplicate, Delete,
 * Apply ...), a focused cuelist editing its first cue, Fixture Controls cards that keep their size
 * when a value is set, and one outline for every lit fixture on the 2D plan.
 *
 * Screenshots (dark and light, 1366x768) when E2E_SHOTS is set, named `fix12-<name>-<theme>.png`;
 * `FIX12_TAG=before` adds a `-before` suffix and runs only the screenshot tests that exist in the
 * old UI too (plan outlines and Fixture Controls cards), to take the "before" pictures.
 *
 * Own server with the real engine on E2E_PORT + 32.
 */

const SHOTS = process.env['E2E_SHOTS'];
const TAG = process.env['FIX12_TAG'] === 'before' ? '-before' : '';
const BEFORE = TAG !== '';
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 32;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-uifixes12-'));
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
test.describe.configure({ mode: 'serial' });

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
    await page.waitForTimeout(350);
    const path = `${SHOTS}/fix12-${name}-${value}${TAG}.png`;
    if (target) await target.screenshot({ path });
    else await page.screenshot({ path });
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

const idList = z.array(z.object({ id: z.string(), name: z.string().optional() }));
const groupsSchema = z.array(
  z.object({
    id: z.string(),
    number: z.number(),
    name: z.string(),
    color: z.string().optional(),
    members: z.array(
      z.object({ fixtureId: z.string().optional(), groupId: z.string().optional() }),
    ),
    planIcon: z.object({ x: z.number(), y: z.number() }).optional(),
  }),
);
const cuelistSchema = z.object({
  id: z.string(),
  cues: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      values: z.record(z.string(), z.record(z.string(), z.unknown())),
    }),
  ),
});
const programmerSchema = z.object({
  selection: z.array(z.string()),
  values: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const raw = (value: number) => ({ kind: 'raw', value });

interface Rig {
  admin: BeaconClient;
  /** Five RGB pars in a row (left to right) and one moving head. */
  pars: string[];
  mover: string;
  listId: string;
  emptyListId: string;
}
let rig: Rig;

test.beforeAll(async () => {
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Fix Hall' })) as { id: string };
  const show = (await admin.rawCommand('show.create', { name: 'Fixes', venueId: venue.id })) as {
    id: string;
  };
  await admin.rawCommand('show.open', { showId: show.id });
  const profile = (model: string, attributes: string[]) => ({
    id: crypto.randomUUID(),
    manufacturer: 'Acme',
    model,
    shortName: model,
    source: 'user',
    modes: [
      {
        id: crypto.randomUUID(),
        name: `${attributes.length}ch`,
        footprint: attributes.length,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  });
  const par = profile('RGB Par', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);
  const mover = profile('RGB Mover', [
    'Dimmer',
    'ColorAdd_R',
    'ColorAdd_G',
    'ColorAdd_B',
    'Pan',
    'Tilt',
    'Zoom',
  ]);
  await admin.rawCommand('profile.add', par);
  await admin.rawCommand('profile.add', mover);
  for (let i = 0; i < 5; i++) {
    await admin.rawCommand('fixture.add', {
      profileId: par.id,
      modeId: par.modes[0]?.id,
      count: 1,
      name: `Par ${i + 1}`,
      universe: 1,
      startAddress: 1 + i * 4,
      position: { x: -4 + i * 2, y: 4, z: 4 },
    });
  }
  await admin.rawCommand('fixture.add', {
    profileId: mover.id,
    modeId: mover.modes[0]?.id,
    count: 1,
    name: 'Mover 1',
    universe: 1,
    startAddress: 21,
    position: { x: 0, y: 7, z: 4 },
  });
  const fixtures = await admin.request('GET', '/fixtures', { schema: idList });
  const ids = fixtures.map((f) => f.id);
  const list = (await admin.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  for (const [number, name] of [
    ['1', 'Intro'],
    ['2', 'Song'],
    ['3', 'Close'],
  ] as const) {
    await admin.rawCommand('cue.create', {
      cuelistId: list.id,
      number,
      name,
      values: { [ids[0] as string]: { Dimmer: raw(0.4) } },
    });
  }
  const empty = (await admin.rawCommand('cuelist.create', { name: 'Empty Set' })) as {
    id: string;
  };
  rig = {
    admin,
    pars: ids.slice(0, 5),
    mover: ids[5] as string,
    listId: list.id,
    emptyListId: empty.id,
  };
});

const groups = () => rig.admin.request('GET', '/groups', { schema: groupsSchema });
const programmer = () => rig.admin.request('GET', '/programmer', { schema: programmerSchema });
const cuelist = (id: string) =>
  rig.admin.request('GET', `/cuelists/${id}`, { schema: cuelistSchema });

async function signIn(page: Page, hash = 'custom'): Promise<void> {
  await rig.admin.rawCommand('selection.clear', {});
  await rig.admin.rawCommand('programmer.clear', {});
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`/#/${hash}`);
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
}

// ---- 1. Groups and Presets: the tile menu --------------------------------------------------

test.describe('tile menus', () => {
  test.skip(BEFORE, 'the old UI has no tile menu');

  test('Groups: right-click Edit, Duplicate, Delete, and no Edit tiles button', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await rig.admin.rawCommand('group.create', {
      name: 'Front',
      color: '#e5484d',
      fixtureIds: [rig.pars[1], rig.pars[0]],
    });
    await rig.admin.rawCommand('group.create', { name: 'Back', fixtureIds: [rig.pars[4]] });
    await signIn(page);
    await closeAllPanels(page);
    await addPanel(page, /^Groups/);
    const tile = (name: string) =>
      page
        .getByRole('list', { name: 'Groups' })
        .getByRole('button', { name: new RegExp(`^(\\d+ )?${name} \\d+ fixtures?`) });
    await expect(tile('Front')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit tiles' })).toHaveCount(0);

    // A tap still selects; a right-click does not.
    await tile('Back').click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Group Back' });
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Select fixtures',
      'Edit…F2',
      'Rename…',
      'Color…',
      'Duplicate',
      'Add selected fixtures',
      'Remove selected fixtures',
      'Show on plan',
      'Delete…',
    ]);
    // Nothing is selected: adding says why.
    await expect(menu.getByRole('menuitem', { name: 'Add selected fixtures' })).toHaveAttribute(
      'title',
      'Select some fixtures first',
    );
    expect((await programmer()).selection).toEqual([]);
    await page.keyboard.press('Escape');

    await tile('Front').click({ button: 'right' });
    await shots(page, 'groups-menu');

    // Duplicate: the next free number, "Front copy", the same members, not on the plan.
    await page.getByRole('menuitem', { name: 'Duplicate' }).click();
    await expect(tile('Front copy')).toBeVisible();
    const front = (await groups()).find((g) => g.name === 'Front');
    const copy = (await groups()).find((g) => g.name === 'Front copy');
    expect(copy?.members).toEqual(front?.members);
    expect(copy?.color).toBe('#e5484d');
    expect(copy?.number).toBe(3);
    expect(copy?.planIcon).toBeUndefined();
    // One undo step.
    await rig.admin.rawCommand('undo', {});
    await expect(tile('Front copy')).toHaveCount(0);
    await rig.admin.rawCommand('redo', {});
    await expect(tile('Front copy')).toBeVisible();

    // Edit… opens the dialog the old Edit tiles mode did.
    await tile('Front copy').click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Edit/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Group Front copy' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('group-members').getByRole('listitem')).toHaveCount(2);
    await shots(page, 'groups-edit-dialog');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Select fixtures from the menu, and Add selected fixtures to another group.
    await tile('Front').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Select fixtures' }).click();
    await expect
      .poll(async () => (await programmer()).selection)
      .toEqual([rig.pars[1], rig.pars[0]]);
    await tile('Back').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Add selected fixtures' }).click();
    await expect
      .poll(async () => (await groups()).find((g) => g.name === 'Back')?.members.length)
      .toBe(3);

    // Delete… asks first.
    await tile('Front copy').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    const confirm = page.getByRole('dialog');
    await expect(confirm).toContainText('Delete group Front copy?');
    expect((await groups()).some((g) => g.name === 'Front copy')).toBe(true);
    await confirm.getByRole('button', { name: 'Delete' }).click();
    await expect(tile('Front copy')).toHaveCount(0);
    expect((await groups()).some((g) => g.name === 'Front copy')).toBe(false);
  });

  test('Groups: Show on plan from the menu, and the plan icon menu is the same list', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await closeAllPanels(page);
    await addPanel(page, /^2D Plan/);
    await addPanel(page, /^Groups/);
    await split(page, 'Groups', '2D Plan', 'right');
    await dockTab(page, '2D Plan').first().click();
    const tile = (name: string) =>
      page
        .getByRole('list', { name: 'Groups' })
        .getByRole('button', { name: new RegExp(`^(\\d+ )?${name} \\d+ fixtures?`) });
    await tile('Back').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Show on plan' }).click();
    await expect(tile('Back').getByTestId('group-on-plan')).toBeVisible();
    await tile('Back').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Remove from plan' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Show on plan' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Remove from plan' }).click();
    await expect(tile('Back').getByTestId('group-on-plan')).toHaveCount(0);
  });

  test('Presets: right-click Apply, Edit, Update, Duplicate, Delete, and no Edit tiles button', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await rig.admin.rawCommand('preset.record', {
      category: 'Intensity',
      name: 'Half',
      values: { byFixture: Object.fromEntries(rig.pars.map((id) => [id, { Dimmer: raw(0.5) }])) },
    });
    await signIn(page);
    await closeAllPanels(page);
    await addPanel(page, /^Presets/);
    await addPanel(page, /^Groups/);
    await split(page, 'Groups', 'Presets', 'right');
    const tile = page.getByRole('button', { name: /Half/ });
    await expect(tile).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit tiles' })).toHaveCount(0);

    // Nothing is selected, so the tile is greyed out (aria-disabled), but its menu still opens.
    // `force`: Playwright waits for an enabled button otherwise; the mouse click is a real one.
    await expect(tile).toHaveAttribute('aria-disabled', 'true');
    await tile.click({ button: 'right', force: true });
    const menu = page.getByRole('menu', { name: 'Preset Half' });
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Apply',
      'Edit…F2',
      'Update from current values…',
      'Duplicate',
      'Approve',
      'Delete…',
    ]);
    // No fixtures are selected: Apply says why.
    await expect(menu.getByRole('menuitem', { name: 'Apply' })).toHaveAttribute(
      'title',
      'Select fixtures first, then apply the preset.',
    );
    await shots(page, 'presets-menu');
    await page.keyboard.press('Escape');

    // Select the Back group's fixtures (a tap), then Apply from the menu.
    await page.getByRole('list', { name: 'Groups' }).getByRole('button', { name: /Back/ }).click();
    await tile.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Apply' }).click();
    await expect
      .poll(async () => Object.keys((await programmer()).values).length)
      .toBeGreaterThan(0);

    // Edit… is the dialog Edit tiles opened: rename, renumber, delete.
    await tile.click({ button: 'right' });
    await page.getByRole('menuitem', { name: /^Edit/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Preset Half' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Name', { exact: true }).fill('Half level');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('button', { name: /Half level/ })).toBeVisible();

    // Duplicate, then delete the copy.
    await page.getByRole('button', { name: /Half level/ }).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Duplicate' }).click();
    const copy = page.getByRole('button', { name: /Half level copy/ });
    await expect(copy).toBeVisible();
    await copy.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete…' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(copy).toHaveCount(0);
    await rig.admin.rawCommand('programmer.clear', {});
  });
});

// ---- 2. A focused cuelist edits its first cue ----------------------------------------------

test.describe('cuelist default cue', () => {
  test.skip(BEFORE, 'the old UI keeps Live as the target');

  test('a cuelist tab selects its first cue and edits go into it; Live stays Live', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    await signIn(page);
    await closeAllPanels(page);
    await addPanel(page, /^Cuelists/);
    await addPanel(page, /^Fixture Controls/);
    await split(page, 'Fixture Controls', 'Worship Set', 'bottom');
    await rig.admin.rawCommand('selection.set', { fixtureIds: [rig.pars[0]] });
    const editsTo = page.getByTestId('edits-to');
    const row = (n: string) => page.locator(`[role="row"][data-number="${n}"]`);

    // The Live tab edits Live, as before.
    await cuelistTab(page, 'Live').click();
    await expect(editsTo).toHaveText('→ Live');

    // A cuelist tab with nothing selected: its first cue is selected and takes the edits.
    await cuelistTab(page, 'Worship Set').click();
    await expect(row('1')).toHaveAttribute('aria-selected', 'true');
    await expect(editsTo).toHaveText('→ Cue 1');
    await expect(editsTo).toHaveAttribute('data-kind', 'cue');
    await shots(page, 'cue-default');
    await page
      .getByRole('group', { name: /swatches/ })
      .getByRole('button', { name: 'Red' })
      .click();
    // The color is stored as the par's channel values (SPEC §4.5).
    await expect
      .poll(
        async () =>
          (await cuelist(rig.listId)).cues[0]?.values[rig.pars[0] as string]?.['ColorAdd_R'],
      )
      .toBeDefined();
    expect((await programmer()).values[rig.pars[0] as string]?.['ColorAdd_R']).toBeUndefined();

    // Another cue, then away and back: the selection that exists is kept.
    await row('3').getByRole('gridcell').first().click();
    await expect(editsTo).toHaveText('→ Cue 3');
    await cuelistTab(page, 'Live').click();
    await expect(editsTo).toHaveText('→ Live');
    await cuelistTab(page, 'Worship Set').click();
    await expect(editsTo).toHaveText('→ Cue 3');

    // An empty cuelist has nothing to select: Live.
    await cuelistTab(page, 'Empty Set').click();
    await expect(page.getByText('This cuelist has no cues yet.')).toBeVisible();
    await expect(editsTo).toHaveText('→ Live');
  });
});

// ---- 3. Fixture Controls cards keep their size ----------------------------------------------

/** Every card of Fixture Controls: its box, border and whether it holds a value. */
async function cards(page: Page) {
  return page.locator('section[data-section]').evaluateAll((sections) =>
    sections.map((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        id: el.getAttribute('data-section') ?? '',
        active: el.getAttribute('data-active') === 'true',
        box: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
        border: [
          style.borderTopWidth,
          style.borderRightWidth,
          style.borderBottomWidth,
          style.borderLeftWidth,
        ],
        borderColor: style.borderTopColor,
        radius: style.borderTopLeftRadius,
      };
    }),
  );
}

test('Fixture Controls: cards keep their size, shape and border width when a value is set', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.setViewportSize({ width: 1366, height: 1100 });
  await closeAllPanels(page);
  await addPanel(page, /^Fixture Controls/);
  await expect(page.getByTestId('edits-to')).toHaveText('→ Live');
  // The moving head alone has every section: intensity, color, position and beam.
  await rig.admin.rawCommand('selection.set', { fixtureIds: [rig.mover] });
  await expect(page.getByText('1 fixture selected')).toBeVisible();
  const panel = page.getByRole('region', { name: 'Intensity' });
  await expect(panel).toBeVisible();
  const before = await cards(page);
  expect(before.map((c) => c.id)).toEqual(expect.arrayContaining(['intensity', 'color']));
  expect(before.every((c) => !c.active)).toBe(true);
  await shots(page, 'fixture-controls-before-change');

  await rig.admin.rawCommand('programmer.setIntensity', { fixtureIds: [rig.mover], level: 0.6 });
  await rig.admin.rawCommand('programmer.setColor', {
    fixtureIds: [rig.mover],
    color: { r: 1, g: 0.2, b: 0, whiteBoost: false },
  });
  await rig.admin.rawCommand('programmer.setAttribute', {
    fixtureIds: [rig.mover],
    attribute: 'Pan',
    value: raw(0.3),
  });
  await rig.admin.rawCommand('programmer.setAttribute', {
    fixtureIds: [rig.mover],
    attribute: 'Zoom',
    value: raw(0.7),
  });
  await expect(page.locator('section[data-active="true"]')).not.toHaveCount(0);
  await page.waitForTimeout(400);
  const after = await cards(page);
  expect(after.some((c) => c.active)).toBe(true);
  await shots(page, 'fixture-controls-after-change');

  if (BEFORE) return;
  // The same cards, in the same place, with the same size, shape and border width.
  expect(after.map((c) => c.id)).toEqual(before.map((c) => c.id));
  for (const [i, card] of after.entries()) {
    const was = before[i];
    if (!was) throw new Error('missing card');
    expect(card.box, card.id).toEqual(was.box);
    expect(card.border, card.id).toEqual(was.border);
    expect(
      card.border.every((w) => w === '2px'),
      card.id,
    ).toBe(true);
    expect(card.radius, card.id).toBe(was.radius);
    // Only the color of the border says "this card holds a value".
    if (card.active) expect(card.borderColor, card.id).not.toBe(was.borderColor);
    else expect(card.borderColor, card.id).toBe(was.borderColor);
  }
  // Releasing it again does not move anything either.
  await rig.admin.rawCommand('programmer.clear', {});
  await expect(page.locator('section[data-active="true"]')).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await cards(page)).toEqual(before);
});

// ---- 4. Plan outlines ---------------------------------------------------------------------------

test.describe('plan outlines', () => {
  test.use({ deviceScaleFactor: 2 });

  test('2D plan: lit fixtures of any color have the same outline (screenshots)', async ({
    page,
  }) => {
    test.setTimeout(120_000);
    // The look is a cue on the output (not Live), so no "Live holds this" marks are drawn.
    const look = (await rig.admin.rawCommand('cuelist.create', { name: 'Outlines' })) as {
      id: string;
    };
    // White, deep blue, red, amber, green: pale and not, on the dark and the light stage.
    const colors = [
      { r: 1, g: 1, b: 1 },
      { r: 0, g: 0, b: 0.3 },
      { r: 0.5, g: 0, b: 0 },
      { r: 1, g: 0.5, b: 0 },
      { r: 0, g: 0.8, b: 0.1 },
    ];
    const color = (c: { r: number; g: number; b: number }) => ({
      kind: 'color',
      color: { ...c, whiteBoost: false },
    });
    const values: Record<string, Record<string, unknown>> = {};
    for (const [i, c] of colors.entries()) {
      values[rig.pars[i] as string] = { Dimmer: raw(1), Color: color(c) };
    }
    values[rig.mover] = {
      Dimmer: raw(1),
      Color: color({ r: 0, g: 0, b: 0.3 }),
      Tilt: raw(0.8),
    };
    await rig.admin.rawCommand('cue.create', { cuelistId: look.id, number: '1', values });
    await rig.admin.rawCommand('cuelist.go', { cuelistId: look.id });

    await signIn(page);
    await closeAllPanels(page);
    await addPanel(page, /^2D Plan/);
    const canvas = page.getByTestId('plan-canvas');
    await expect(canvas).toHaveAttribute('data-view', /.+/);
    await expect(page.getByTestId('plan-view-label')).toHaveText('On stage');
    // Zoom in on the row of fixtures (the wheel zooms around the pointer).
    const box = await canvas.boundingBox();
    if (!box) throw new Error('no canvas');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.55);
    for (let i = 0; i < 6; i++) await page.mouse.wheel(0, -300);
    await page.waitForTimeout(1500);
    await shots(page, 'plan-outlines', canvas);
    // Selected too: all six.
    await rig.admin.rawCommand('selection.set', { fixtureIds: [...rig.pars, rig.mover] });
    await page.waitForTimeout(600);
    await shots(page, 'plan-outlines-selected', canvas);
    await rig.admin.rawCommand('selection.clear', {});
    await rig.admin.rawCommand('cuelist.release', { cuelistId: look.id });
  });
});
