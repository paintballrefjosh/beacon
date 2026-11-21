import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

const SHOTS = process.env['E2E_SHOTS'];
const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/b2m3-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** Start from an empty workspace so each panel gets the whole window. */
async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag a panel's tab onto the edge of the panel next to it to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await page.getByRole('tab', { name: tab }).boundingBox();
  const to = await page
    .getByRole('tabpanel')
    .or(page.locator('.dv-groupview').filter({ has: page.getByRole('tab', { name: target }) }))
    .first()
    .boundingBox();
  if (!from || !to) return;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

const anyJson = z.any();

interface Seed {
  client: BeaconClient;
  showId: string;
  venueId: string;
  fixtureIds: string[];
  presetIds: Record<string, string>;
}

/**
 * Creates a venue with eight fixtures and a show through the API. Recording cues from the
 * programmer does not exist yet, so cue values are written with `cue.update`.
 */
async function seedShow(): Promise<Seed> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Program Chapel' })) as {
    id: string;
  };
  const show = (await client.rawCommand('show.create', {
    name: 'Program Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });

  const uid = () => crypto.randomUUID();
  const profile = (name: string, channels: object[]) => {
    const id = uid();
    return {
      id,
      manufacturer: 'Acme',
      model: name,
      shortName: name,
      source: 'user',
      modes: [{ id: uid(), name: 'Standard', footprint: channels.length, channels }],
    };
  };
  const par = profile(
    'LED Par',
    ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((attribute, offset) => ({
      offset,
      attribute,
    })),
  );
  const mover = profile('Spot 300', [
    { offset: 0, attribute: 'Pan' },
    { offset: 1, attribute: 'Tilt' },
    { offset: 2, attribute: 'Dimmer' },
    {
      offset: 3,
      attribute: 'Gobo1',
      capabilities: [
        { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
        { id: 'gobo-star', name: 'Star', kind: 'slot', dmxFrom: 10, dmxTo: 19 },
        { id: 'gobo-dots', name: 'Dots', kind: 'slot', dmxFrom: 20, dmxTo: 29 },
      ],
    },
  ]);
  await client.rawCommand('profile.add', par);
  await client.rawCommand('profile.add', mover);
  const add = (p: typeof par, count: number, name: string, startAddress: number) =>
    client.rawCommand('fixture.add', {
      profileId: p.id,
      modeId: p.modes[0]?.id,
      count,
      name,
      universe: 1,
      startAddress,
      position: { x: -3, y: 2, z: 5 },
      spacing: { x: 1.5, y: 0, z: 0 },
    });
  await add(par, 6, 'Front {n}', 1);
  await add(mover, 2, 'Mover {n}', 101);
  const fixtures = await client.request('GET', '/fixtures', {
    schema: z.array(z.object({ id: z.string() })),
  });
  const fixtureIds = fixtures.map((f) => f.id);

  await client.rawCommand('group.create', {
    name: 'Front pars',
    color: '#e5484d',
    fixtureIds: fixtureIds.slice(0, 6),
  });
  await client.rawCommand('group.create', {
    name: 'Movers',
    color: '#3e63dd',
    fixtureIds: fixtureIds.slice(6),
  });
  await client.rawCommand('group.create', { name: 'Everything', fixtureIds });

  const presetIds: Record<string, string> = {};
  const record = async (
    key: string,
    category: string,
    name: string,
    values: Record<string, unknown>,
  ) => {
    const out = (await client.rawCommand('preset.record', {
      category,
      name,
      values: { byFixture: Object.fromEntries(fixtureIds.slice(0, 6).map((f) => [f, values])) },
    })) as { preset: { id: string } };
    presetIds[key] = out.preset.id;
  };
  const color = (r: number, g: number, b: number) => ({
    ColorAdd_R: { kind: 'raw', value: r },
    ColorAdd_G: { kind: 'raw', value: g },
    ColorAdd_B: { kind: 'raw', value: b },
  });
  await record('warm', 'Color', 'Warm white', color(1, 0.55, 0.15));
  await record('cool', 'Color', 'Cool blue', color(0.1, 0.35, 1));
  await record('red', 'Color', 'Red', color(1, 0, 0));
  await record('amber', 'Color', 'Amber', color(1, 0.3, 0));
  await record('full', 'Intensity', 'Full', { Dimmer: { kind: 'raw', value: 1 } });
  await record('half', 'Intensity', 'Half', { Dimmer: { kind: 'raw', value: 0.5 } });
  return { client, showId: show.id, venueId: venue.id, fixtureIds, presetIds };
}

test.describe.configure({ mode: 'serial' });

// This spec keeps its venue and open show: the open show cannot be deleted, and smoke.spec.ts
// expects a server with no venue yet. Its file name sorts after the others so it runs last.
let seed: Seed | undefined;

test('programs a cuelist: create, add cues, edit timing and mode, see tracked values', async ({
  page,
}) => {
  seed = await seedShow();
  const { client, fixtureIds, presetIds } = seed;

  await page.goto('/');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  // ---- Groups and Presets pools ----------------------------------------------------------
  await addPanel(page, /^Groups/);
  await expect(page.getByRole('button', { name: /Front pars/ })).toBeVisible();
  await page.getByRole('button', { name: /Front pars/ }).click();
  await expect(page.getByText('6 fixtures selected')).toBeVisible();
  await shot(page, 'groups');
  await page.getByRole('button', { name: 'Record group' }).click();
  await shot(page, 'groups-record-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Edit tiles' }).click();
  await page.getByRole('button', { name: /Movers/ }).click();
  await shot(page, 'groups-edit-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Edit tiles' }).click();

  await addPanel(page, /^Presets/);
  await page.getByRole('tab', { name: /^Color/ }).click();
  await expect(page.getByRole('button', { name: /Warm white/ })).toBeVisible();
  await shot(page, 'presets-color');
  await page.getByRole('tab', { name: /^Intensity/ }).click();
  await shot(page, 'presets-intensity');
  await page.getByRole('tab', { name: /^Color/ }).click();
  await page.getByRole('button', { name: 'Edit tiles' }).click();
  await page.getByRole('button', { name: /3 Red Colour/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await shot(page, 'presets-delete-dialog');
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await page.getByRole('button', { name: 'Edit tiles' }).click();

  // ---- Cuelists: create one -----------------------------------------------------------------
  await addPanel(page, /^Cuelists/);
  await page.getByRole('button', { name: 'New cuelist' }).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name').fill('Worship Set');
  await shot(page, 'cuelist-dialog');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Cuelist 1 Worship Set/ })).toBeVisible();

  // ---- Cue Sheet: add three cues ---------------------------------------------------------
  await addPanel(page, /^Cue Sheet/);
  const addCue = page
    .getByRole('toolbar', { name: 'Cue sheet tools' })
    .getByRole('button', { name: 'Add cue' });
  for (let i = 1; i <= 3; i++) {
    await addCue.click();
    await expect(page.locator(`[role="row"][data-number="${i}"]`)).toBeVisible();
  }

  // Timing: double-click the fade-in of cue 1 and type a new time.
  const cue1 = page.locator('[role="row"][data-number="1"]');
  await cue1.locator('[data-col="fadeIn"]').dblclick();
  await page.getByRole('textbox', { name: /Edit In of cue 1/ }).fill('3');
  await page.keyboard.press('Enter');
  await expect(cue1.locator('[data-col="fadeIn"]')).toHaveText('3');
  // Tab moves to the next cell: name -> fade in -> fade out.
  await cue1.locator('[data-col="name"]').dblclick();
  await page.getByRole('textbox', { name: /Edit Name of cue 1/ }).fill('Intro');
  await page.keyboard.press('Tab');
  await page.getByRole('textbox', { name: /Edit In of cue 1/ }).press('Tab');
  await page.getByRole('textbox', { name: /Edit Out of cue 1/ }).fill('1.5');
  await page.keyboard.press('Enter');
  await expect(cue1.locator('[data-col="name"]')).toHaveText('Intro');
  await expect(cue1.locator('[data-col="fadeOut"]')).toHaveText('1.5');

  // Mode: cue 2 and 3 become tracking cues.
  for (const n of [2, 3]) {
    const row = page.locator(`[role="row"][data-number="${n}"]`);
    await row.getByRole('button', { name: new RegExp(`Cue ${n} mode: Blocked`) }).click();
    await expect(
      row.getByRole('button', { name: new RegExp(`Cue ${n} mode: Tracking`) }),
    ).toBeVisible();
  }
  // Trigger: cue 3 follows after 2 s.
  const cue3 = page.locator('[role="row"][data-number="3"]');
  await cue3.getByRole('combobox', { name: 'Trigger of cue 3' }).selectOption('follow');
  await cue3.locator('[data-col="wait"]').dblclick();
  await page.getByRole('textbox', { name: /Edit Time of cue 3/ }).fill('2');
  await page.keyboard.press('Enter');
  await expect(cue3.locator('[data-col="wait"]')).toHaveText('2 s');

  // ---- Values arrive through the API (recording needs the programmer, next wave) ------------
  const lists = (await client.request('GET', '/cuelists', {
    query: { include: 'cues' },
    schema: anyJson,
  })) as { name: string; cues: { id: string; number: string }[] }[];
  const cues = lists.find((l) => l.name === 'Worship Set')?.cues ?? [];
  const idOf = (n: string) => cues.find((c) => c.number === n)?.id ?? '';
  const [f1, f2, f3] = fixtureIds;
  const raw = (value: number) => ({ kind: 'raw', value });
  await client.rawCommand('cue.update', {
    cueId: idOf('1'),
    values: {
      [f1 as string]: {
        Dimmer: raw(1),
        ColorAdd_R: raw(1),
        ColorAdd_G: raw(0.6),
        ColorAdd_B: raw(0.2),
      },
      [f2 as string]: {
        Dimmer: raw(0.8),
        ColorAdd_R: { kind: 'preset', presetId: presetIds['warm'] },
      },
      [f3 as string]: { Dimmer: raw(0.4) },
    },
  });
  await client.rawCommand('cue.update', {
    cueId: idOf('2'),
    values: { [f1 as string]: { Dimmer: raw(0.5) } },
  });
  await client.rawCommand('cue.update', {
    cueId: idOf('3'),
    values: { [f3 as string]: { Dimmer: raw(0) } },
  });

  // Select cue 2 and open the Cue Editor on it.
  await page.locator('[role="row"][data-number="2"]').getByRole('gridcell').first().click();
  await shot(page, 'cue-sheet');
  await addPanel(page, /^Cue Editor/);
  await expect(
    page.getByRole('heading', { name: /Cue 2 .* in Worship Set \(Tracking\)/ }),
  ).toBeVisible();

  const front1 = page.locator('[role="rowgroup"][data-fixture="1"]');
  const dimmer = front1.locator('[role="row"][data-attribute="Dimmer"]');
  const red = front1.locator('[role="row"][data-attribute="ColorAdd_R"]');
  await expect(dimmer).toHaveAttribute('data-state', 'recorded');
  await expect(dimmer).toContainText('Recorded here');
  await expect(dimmer).toContainText('50%');
  await expect(red).toHaveAttribute('data-state', 'tracked');
  await expect(red).toContainText('Tracked from cue 1');
  await shot(page, 'cue-editor');

  // Editing a tracked value records it here.
  await red.getByRole('button', { name: /Edit value of/ }).dblclick();
  await page.getByRole('textbox', { name: /Edit 1 Front 1 ColorAdd_R/ }).fill('80');
  await page.keyboard.press('Enter');
  await expect(red).toHaveAttribute('data-state', 'recorded');
  await expect(red).toContainText('80%');
  // ...and removing it hands control back to the earlier cue.
  await red.getByRole('button', { name: /Remove .*ColorAdd_R/ }).click();
  await expect(red).toHaveAttribute('data-state', 'tracked');

  // A fixture the cue does not record shows as tracked from cue 1; a preset reference is a chip.
  await page.getByRole('tab', { name: 'Cue Sheet' }).click();
  await page.locator('[role="row"][data-number="1"]').getByRole('gridcell').first().click();
  await page.getByRole('tab', { name: 'Cue Editor' }).click();
  await expect(page.getByText('P 1 Warm white')).toBeVisible();
  await shot(page, 'cue-editor-blocked');

  // Side by side, as a programmer would work: pools on the left, sheet and editor on the right.
  await split(page, 'Cue Editor', 'Cue Sheet', 'right');
  await split(page, 'Cuelists', 'Cue Sheet', 'bottom');
  await page.getByRole('tab', { name: 'Cue Sheet' }).click();
  await shot(page, 'workspace');

  // The other themes: dim (stage) and light.
  for (const [theme, name] of [
    ['Dim (stage)', 'workspace-dim'],
    ['Light', 'workspace-light'],
  ] as const) {
    await page.getByRole('button', { name: 'Theme' }).click();
    await page.getByRole('menuitemradio', { name: theme }).click();
    await shot(page, name);
  }
  await page.getByRole('button', { name: 'Theme' }).click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
});
