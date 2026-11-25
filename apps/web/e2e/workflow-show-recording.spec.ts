import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';
import { setTheme } from './menu.js';

const SHOTS = process.env['E2E_SHOTS'];
const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/c1m3-${name}.png` });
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
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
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

/** The DMX values of universe 1 as the server outputs them right now (via the output topic). */
async function readUniverse(page: Page): Promise<number[]> {
  const base64 = await page.evaluate(
    () =>
      new Promise<string>((resolve, reject) => {
        const socket = new WebSocket(`ws://${location.host}/api/v1/ws`);
        const timer = setTimeout(() => reject(new Error('no output frame')), 5000);
        socket.onopen = () =>
          socket.send(JSON.stringify({ type: 'subscribe', topics: ['output:1'] }));
        socket.onmessage = (message: MessageEvent<string>) => {
          const parsed = JSON.parse(message.data) as {
            type: string;
            topic?: string;
            data?: { data: string };
          };
          if (parsed.type === 'event' && parsed.topic === 'output:1' && parsed.data) {
            clearTimeout(timer);
            socket.close();
            resolve(parsed.data.data);
          }
        };
      }),
  );
  return [...Buffer.from(base64, 'base64')];
}

const anyJson = z.any();

interface Seed {
  client: BeaconClient;
  fixtureIds: string[];
  cuelistId: string;
}

/** A venue with four RGB pars (1-16) and two movers (101-...), groups and one cuelist. */
async function seedShow(): Promise<Seed> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Record Chapel' })) as {
    id: string;
  };
  const show = (await client.rawCommand('show.create', {
    name: 'Record Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });

  const uid = () => crypto.randomUUID();
  const profile = (name: string, channels: object[]) => ({
    id: uid(),
    manufacturer: 'Acme',
    model: name,
    shortName: name,
    source: 'user',
    modes: [{ id: uid(), name: 'Standard', footprint: channels.length, channels }],
  });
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
      attribute: 'Shutter1Strobe',
      name: 'Strobe',
      capabilities: [
        { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
        { id: 'strobe', name: 'Strobe slow to fast', kind: 'strobe', dmxFrom: 10, dmxTo: 255 },
      ],
    },
    {
      offset: 4,
      attribute: 'Gobo1',
      capabilities: [
        { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
        { id: 'gobo-star', name: 'Gobo 2 Star', kind: 'slot', dmxFrom: 10, dmxTo: 19 },
        { id: 'gobo-dots', name: 'Gobo 3 Dots', kind: 'slot', dmxFrom: 20, dmxTo: 29 },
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
  await add(par, 4, 'Front {n}', 1);
  await add(mover, 2, 'Mover {n}', 101);
  const fixtures = await client.request('GET', '/fixtures', {
    schema: z.array(z.object({ id: z.string() })),
  });
  const fixtureIds = fixtures.map((f) => f.id);
  await client.rawCommand('group.create', {
    name: 'Front pars',
    color: '#e5484d',
    fixtureIds: fixtureIds.slice(0, 4),
  });
  await client.rawCommand('group.create', {
    name: 'Movers',
    color: '#3e63dd',
    fixtureIds: fixtureIds.slice(4),
  });
  const cuelist = (await client.rawCommand('cuelist.create', { name: 'Worship Set' })) as {
    id: string;
  };
  return { client, fixtureIds, cuelistId: cuelist.id };
}

test.describe.configure({ mode: 'serial' });

// This spec keeps its venue and open show (the open show cannot be deleted); its file name sorts
// after the other specs so that they do not trip over it.
test('programs two cues from the programmer, plays them back on the faders and checks the output', async ({
  page,
}) => {
  const { client, fixtureIds, cuelistId } = await seedShow();
  const programmerOf = async () =>
    (await client.request('GET', '/programmer', { schema: anyJson })) as {
      selection: string[];
      values: Record<string, Record<string, unknown>>;
      mode: string;
    };

  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  // ---- select fixtures: a group tap reaches the server programmer selection ----------------
  await addPanel(page, /^Groups/);
  await page.getByRole('button', { name: /Front pars/ }).click();
  await expect(page.getByText('4 fixtures selected')).toBeVisible();
  await addPanel(page, /^Fixture Controls/);
  await expect(page.getByText('4 fixtures selected')).toBeVisible();
  await expect.poll(async () => (await programmerOf()).selection).toEqual(fixtureIds.slice(0, 4));
  await expect(page.getByRole('region', { name: 'Intensity' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Color' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Position' })).toHaveCount(0);

  // ---- cue 1: full, red ---------------------------------------------------------------------
  await page.getByRole('button', { name: 'Intensity full' }).click();
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Red', exact: true })
    .click();
  await expect(page.getByRole('region', { name: 'Intensity' })).toHaveAttribute(
    'data-active',
    'true',
  );
  await expect(page.getByRole('region', { name: 'Color' })).toHaveAttribute('data-active', 'true');
  await shot(page, 'programmer-pars');
  // Live output: fixture 1 (1-4) full with red.
  await expect.poll(async () => (await readUniverse(page)).slice(0, 4)).toEqual([255, 255, 0, 0]);

  // Live never records: copy it from the Live tab and paste it into a new cue (no cue selected).
  await addPanel(page, /^Cuelists/);
  await cuelistTab(page, 'Live').click();
  await expect(page.getByRole('button', { name: /^Record/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByText(/Copied \d+ values from Live/)).toBeVisible();
  await cuelistTab(page, 'Worship Set').click();
  await page.locator('[data-cue-keys]').first().focus();
  await page.keyboard.press('Control+v');
  await expect(page.locator('[role="row"][data-number="1"]')).toBeVisible();
  await shot(page, 'paste-from-live');
  // Pasting does not clear Live: the user clears it.
  expect(Object.keys((await programmerOf()).values).length).toBeGreaterThan(0);
  await cuelistTab(page, 'Live').click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect.poll(async () => Object.keys((await programmerOf()).values).length).toBe(0);
  await expect.poll(async () => (await readUniverse(page)).slice(0, 4)).toEqual([0, 0, 0, 0]);

  // ---- cue 2: half, blue --------------------------------------------------------------------
  await dockTab(page, 'Fixture Controls').click();
  await page.getByRole('button', { name: 'Intensity 50 percent' }).click();
  await page
    .getByRole('group', { name: 'Color swatches' })
    .getByRole('button', { name: 'Blue', exact: true })
    .click();
  await dockTab(page, 'Live').click();
  await cuelistTab(page, 'Live').click();
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await cuelistTab(page, 'Worship Set').click();
  await page.locator('[data-cue-keys]').first().focus();
  // No cue selected: the paste makes cue 2 (with a cue selected it would merge into that cue).
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+v');
  await expect(page.locator('[role="row"][data-number="2"]')).toBeVisible();

  const cues = (await client.request('GET', `/cuelists/${cuelistId}`, {
    schema: anyJson,
  })) as { cues: { number: string; values: Record<string, Record<string, unknown>> }[] };
  expect(cues.cues.map((c) => c.number)).toEqual(['1', '2']);
  const first = cues.cues[0]?.values[fixtureIds[0] as string];
  expect(first?.['Dimmer']).toEqual({ kind: 'raw', value: 1 });

  // The paste selected the new cue; back on the Live tab the edits go to Live again.
  await cuelistTab(page, 'Live').click();

  // ---- movers: position pad, capability buttons, blind mode ---------------------------------
  await page.getByRole('tab', { name: 'Groups' }).click();
  await page.getByRole('button', { name: /Movers/ }).click();
  await dockTab(page, 'Fixture Controls').click();
  await expect(page.getByRole('region', { name: 'Position' })).toBeVisible();
  const pad = page.getByRole('application', { name: 'Pan and tilt pad' });
  const box = await pad.boundingBox();
  if (box) await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.25);
  await expect(page.getByRole('status', { name: 'Pan and tilt' })).toHaveText('Pan 75%, tilt 75%');
  await page.getByRole('button', { name: 'Strobe slow to fast' }).click();
  await page.getByRole('button', { name: 'Gobo 3 Dots' }).click();
  await expect(page.getByRole('region', { name: 'Position' })).toHaveAttribute(
    'data-active',
    'true',
  );
  await shot(page, 'programmer-movers');
  // The panel has no Blind button: a buffer is made blind from elsewhere (an AI assistant, the
  // API), and the BLIND banner then has the way back.
  await client.rawCommand('programmer.setMode', { mode: 'blind' });
  await expect(page.getByText('BLIND', { exact: true })).toBeVisible();
  await expect.poll(async () => (await programmerOf()).mode).toBe('blind');
  await shot(page, 'programmer-blind');
  await page.getByRole('button', { name: 'Go live', exact: true }).click();
  await expect.poll(async () => (await programmerOf()).mode).toBe('live');
  // Clear is on the Live tab.
  await dockTab(page, 'Live').click();
  await page.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect.poll(async () => Object.keys((await programmerOf()).values).length).toBe(0);
  await dockTab(page, 'Fixture Controls').click();
  for (const theme of ['Dim (stage)', 'Light']) {
    await setTheme(page, theme);
    await shot(page, `programmer-${theme.startsWith('Dim') ? 'dim' : 'light'}`);
  }
  await setTheme(page, 'Dark');

  // ---- playback: GO through the cues on the faders, watch the cue sheet and the output -------
  await addPanel(page, /^Playback/);
  await dockTab(page, 'Live').click();
  await cuelistTab(page, 'Worship Set').click();
  await expect(dockTab(page, 'Worship Set')).toBeVisible();
  await split(page, 'Worship Set', 'Playback', 'right');
  await expect(page.getByRole('slider', { name: 'Grand Master' })).toBeVisible();
  const row = (n: number) => page.locator(`[role="row"][data-number="${n}"]`);
  await expect(row(2)).toBeVisible();

  await page.locator('[data-cuelist="1"]').getByRole('button', { name: 'GO Worship Set' }).click();
  await expect(row(1)).toHaveAttribute('data-live', 'true');
  await expect(row(2)).toHaveAttribute('data-next', 'true');
  await expect.poll(async () => (await readUniverse(page)).slice(0, 4)).toEqual([255, 255, 0, 0]);
  const live = page.locator('[data-cuelist="1"]');
  await expect(live.locator('[data-role="current"]')).toContainText('1');
  await expect(live.locator('[data-role="next"]')).toContainText('2');
  await shot(page, 'playback-cue1');

  // Space is GO on the focused cuelist (the GO button focused it; click a neutral spot first).
  await row(1).getByRole('gridcell').first().click();
  await page.keyboard.press('Space');
  await expect(row(2)).toHaveAttribute('data-live', 'true');
  await expect(row(1)).not.toHaveAttribute('data-live', 'true');
  // Cue 2 is 50 % blue: dimmer about half, (almost) no red, blue full.
  await expect
    .poll(async () => {
      const [dimmer = 0, red = 0, , blue = 0] = (await readUniverse(page)).slice(0, 4);
      return dimmer >= 127 && dimmer <= 128 && red < 20 && blue === 255;
    })
    .toBe(true);
  const playback = (await client.request('GET', '/playback', { schema: anyJson })) as {
    cuelists: { activeCueNumber: string | null }[];
  };
  expect(playback.cuelists[0]?.activeCueNumber).toBe('2');
  await shot(page, 'playback-cue2');

  // Grand Master and blackout reach the output.
  await page.getByRole('slider', { name: 'Grand Master' }).focus();
  await page.keyboard.press('Home');
  await expect.poll(async () => (await readUniverse(page))[0]).toBe(0);
  await page.keyboard.press('End');
  await expect.poll(async () => (await readUniverse(page))[0]).toBeGreaterThanOrEqual(127);
  await page.getByRole('button', { name: 'Blackout', exact: true }).click();
  await expect(page.getByRole('button', { name: 'BLACKOUT ON' })).toBeVisible();
  await expect.poll(async () => (await readUniverse(page))[0]).toBe(0);
  await shot(page, 'playback-blackout');
  await page.getByRole('button', { name: 'BLACKOUT ON' }).click();

  // Release all asks first.
  await page.getByRole('button', { name: 'Release all' }).click();
  await expect(page.getByRole('dialog')).toContainText('Release all cuelists?');
  await shot(page, 'playback-release-all');
  await page.getByRole('dialog').getByRole('button', { name: 'Release all' }).click();
  await expect(row(2)).not.toHaveAttribute('data-live', 'true');
  await expect.poll(async () => (await readUniverse(page)).slice(0, 4)).toEqual([0, 0, 0, 0]);
});
