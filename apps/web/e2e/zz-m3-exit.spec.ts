import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M3 exit criteria (SPEC §16): "Program a 10-cue service and run it; preview any cue without
 * output change". Self-contained: it seeds its own venue, show and cuelist through the API,
 * runs the service with GO, then previews cues in the 2D plan while checking, through the
 * output WebSocket, that the DMX output never moves.
 *
 * The file name sorts last: it keeps its venue and open show (an open show cannot be deleted
 * and smoke.spec.ts needs an empty server, so every other spec must run before the ones that
 * leave data behind).
 */

const SHOTS = process.env['E2E_SHOTS'];
const BASE = `http://127.0.0.1:${process.env['E2E_PORT'] ?? 18080}`;

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/c2m3-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag a panel's tab onto the edge of the panel next to it to split the workspace. */
async function split(page: Page, tab: string, target: string, edge: 'right' | 'bottom') {
  const from = await page.getByRole('tab', { name: tab }).boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: page.getByRole('tab', { name: target }) })
    .first()
    .boundingBox();
  if (!from || !to) throw new Error('cannot split: tab or target not found');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  const x = edge === 'right' ? to.x + to.width - 24 : to.x + to.width / 2;
  const y = edge === 'bottom' ? to.y + to.height - 24 : to.y + to.height / 2;
  await page.mouse.move(x, y, { steps: 12 });
  await page.mouse.up();
}

/** The current 512 slots of a universe, read from the output WebSocket like the Output Monitor. */
async function readUniverse(page: Page, universe = 1): Promise<number[]> {
  return page.evaluate(
    (u) =>
      new Promise<number[]>((resolve, reject) => {
        const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${scheme}://${location.host}/api/v1/ws`);
        const timer = setTimeout(() => {
          ws.close();
          reject(new Error('no output frame'));
        }, 5000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', topics: [`output:${u}`] }));
        ws.onmessage = (message: MessageEvent<string>) => {
          const msg = JSON.parse(message.data) as {
            type: string;
            topic?: string;
            data?: { data: string };
          };
          if (msg.type !== 'event' || msg.topic !== `output:${u}` || !msg.data) return;
          clearTimeout(timer);
          ws.close();
          resolve(Array.from(atob(msg.data.data), (c) => c.charCodeAt(0)));
        };
      }),
    universe,
  );
}

/** Slots `from..from+count-1` (1-based DMX addresses). */
const slots = (frame: number[], from: number, count: number): number[] =>
  frame.slice(from - 1, from - 1 + count);

function expectClose(actual: number[], expected: number[]): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, i) => expect(Math.abs(value - (expected[i] ?? 0))).toBeLessThanOrEqual(1));
}

const eight = (value: number): number[] => Array.from({ length: 8 }, () => value);

const playbackSchema = z.object({
  cuelists: z.array(z.object({ activeCueNumber: z.string().nullable() })),
});
/** The cue number the first cuelist is on. */
const activeCue = async (client: BeaconClient): Promise<string | null | undefined> =>
  (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
    ?.activeCueNumber;

const cuelistsSchema = z.array(
  z.object({ name: z.string(), cues: z.array(z.object({ number: z.string(), mode: z.string() })) }),
);

const idList = z.array(z.object({ id: z.string(), name: z.string() }));
const raw = (value: number) => ({ kind: 'raw', value });

interface Seed {
  client: BeaconClient;
  cuelistId: string;
  cueIds: Record<string, string>;
}

// DMX layout: 8 dimmers 1-8, 10 RGB pars (Dimmer R G B) from 21, 2 moving heads
// (Pan Tilt Dimmer R G B) from 101.
const PAR_BASE = 21;
const MOVER_BASE = 101;

async function seedService(): Promise<Seed> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Exit Hall' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Sunday Service',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });

  const uid = () => crypto.randomUUID();
  const profile = (name: string, attributes: string[], extra: Record<string, unknown> = {}) => ({
    id: uid(),
    manufacturer: 'Acme',
    model: name,
    shortName: name,
    source: 'user',
    ...extra,
    modes: [
      {
        id: uid(),
        name: 'Standard',
        footprint: attributes.length,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  });
  const dimmer = profile('Dimmer', ['Dimmer']);
  const par = profile('LED Par', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B']);
  const mover = profile(
    'Spot 250',
    ['Pan', 'Tilt', 'Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'],
    {
      // A hand-built profile that states its travel: the plan uses it for the beam indicator.
      physical: { panRangeDeg: 540, tiltRangeDeg: 270 },
    },
  );
  for (const p of [dimmer, par, mover]) await client.rawCommand('profile.add', p);

  const add = (
    p: { id: string; modes: { id: string }[] },
    count: number,
    name: string,
    startAddress: number,
    position: { x: number; y: number; z: number },
    spacing: { x: number; y: number; z: number },
  ) =>
    client.rawCommand('fixture.add', {
      profileId: p.id,
      modeId: p.modes[0]?.id,
      count,
      name,
      universe: 1,
      startAddress,
      position,
      spacing,
    });
  await add(dimmer, 8, 'Dim {n}', 1, { x: -7, y: 7, z: 4 }, { x: 2, y: 0, z: 0 });
  await add(par, 10, 'Par {n}', PAR_BASE, { x: -6.75, y: 4.5, z: 5 }, { x: 1.5, y: 0, z: 0 });
  await add(mover, 2, 'Mover {n}', MOVER_BASE, { x: -2, y: 2, z: 6 }, { x: 4, y: 0, z: 0 });

  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const ids = (prefix: string) =>
    fixtures.filter((f) => f.name.startsWith(prefix)).map((f) => f.id);
  const dims = ids('Dim');
  const pars = ids('Par');
  const movers = ids('Mover');
  expect([dims.length, pars.length, movers.length]).toEqual([8, 10, 2]);

  const list = (await client.rawCommand('cuelist.create', { name: 'Service' })) as { id: string };

  // Program in the blind programmer (nothing reaches the output while programming), then
  // record each look as a cue, like an operator would.
  await client.rawCommand('programmer.setMode', { mode: 'blind' });
  type Step = [fixtureIds: string[], attribute: string, value: number];
  const cueIds: Record<string, string> = {};
  const record = async (
    number: string,
    name: string,
    recordMode: 'blocked' | 'tracking',
    steps: Step[],
  ) => {
    for (const [fixtureIds, attribute, value] of steps) {
      await client.rawCommand('programmer.setAttribute', {
        fixtureIds,
        attribute,
        value: raw(value),
      });
    }
    const out = (await client.rawCommand('cue.record', {
      cuelistId: list.id,
      cueNumber: number,
      recordMode,
      name,
    })) as { cue: { id: string } };
    cueIds[number] = out.cue.id;
  };
  const colour = (fixtureIds: string[], r: number, g: number, b: number): Step[] => [
    [fixtureIds, 'ColorAdd_R', r],
    [fixtureIds, 'ColorAdd_G', g],
    [fixtureIds, 'ColorAdd_B', b],
  ];
  const aim = (pan: number, tilt: number): Step[] => [
    [movers, 'Pan', pan],
    [movers, 'Tilt', tilt],
  ];

  await record('1', 'Pre-service', 'blocked', [
    [dims, 'Dimmer', 0.2],
    [pars, 'Dimmer', 0.2],
    ...colour(pars, 1, 0.6, 0.2),
  ]);
  await record('2', 'Welcome', 'blocked', [
    [dims, 'Dimmer', 1],
    [pars, 'Dimmer', 0.8],
    ...colour(pars, 1, 0.4, 0),
  ]);
  await record('3', 'Worship 1', 'tracking', [
    [pars, 'Dimmer', 1],
    ...colour(pars, 0, 0.2, 1),
    [movers, 'Dimmer', 1],
    ...colour(movers, 1, 1, 1),
    ...aim(0.25, 0.75),
  ]);
  await record('4', 'Worship 2', 'tracking', [[dims, 'Dimmer', 0.6], ...aim(0.75, 0.6)]);
  await record('5', 'Message', 'blocked', [
    [dims, 'Dimmer', 0.4],
    [pars, 'Dimmer', 0.6],
    ...colour(pars, 1, 0.6, 0.2),
    [movers, 'Dimmer', 0],
  ]);
  await record('6', 'Prayer', 'tracking', [[pars, 'Dimmer', 0.4]]);
  await record('7', 'Response', 'tracking', [[dims, 'Dimmer', 0.8], ...colour(pars, 0, 1, 0.2)]);
  await record('8', 'Offering', 'blocked', [
    [dims, 'Dimmer', 0.6],
    [pars, 'Dimmer', 0.6],
    ...colour(pars, 0.6, 0, 1),
    [movers, 'Dimmer', 1],
    ...colour(movers, 1, 1, 1),
    ...aim(0.5, 0.8),
  ]);
  await record('9', 'Closing song', 'tracking', [[pars, 'Dimmer', 1], ...aim(0.2, 0.8)]);
  await record('10', 'Postlude', 'blocked', [
    [dims, 'Dimmer', 0.4],
    [pars, 'Dimmer', 0.4],
    ...colour(pars, 1, 0.6, 0.2),
  ]);

  // Cue 6 follows cue 5 (after 1 s); cue 10 links back to cue 1 once.
  await client.rawCommand('cue.update', {
    cueId: cueIds['6'],
    trigger: { kind: 'follow', waitSec: 1 },
  });
  await client.rawCommand('cue.update', {
    cueId: cueIds['10'],
    link: { cueId: cueIds['1'], loopCount: 1 },
  });
  await client.rawCommand('programmer.setMode', { mode: 'live' });
  return { client, cuelistId: list.id, cueIds };
}

const go = (client: BeaconClient, cuelistId: string) =>
  client.rawCommand('cuelist.go', { cuelistId });

const rowOf = (page: Page, name: string): Locator =>
  page.locator(`li[data-fixture-name="${name}"]`);

test.describe.configure({ mode: 'serial' });

test('M3 exit: program a 10-cue service, run it, preview any cue without output change', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const { client, cuelistId, cueIds } = await seedService();

  // ---- the service as recorded --------------------------------------------------------------
  const lists = await client.request('GET', '/cuelists', {
    query: { include: 'cues' },
    schema: cuelistsSchema,
  });
  const cues = lists.find((l) => l.name === 'Service')?.cues ?? [];
  expect(cues.map((c) => c.number)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  expect(cues.filter((c) => c.mode === 'tracking').length).toBe(5);
  expect(cues.filter((c) => c.mode === 'blocked').length).toBe(5);

  // ---- UI: the 2D plan beside the Cue Sheet -------------------------------------------------
  await page.goto('/');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);

  await addPanel(page, /^2D Plan/);
  await addPanel(page, /^Cue Sheet/);
  await addPanel(page, /^Cuelists/);
  await split(page, 'Cue Sheet', '2D Plan', 'right');
  await split(page, 'Cuelists', 'Cue Sheet', 'bottom');
  await page.getByRole('tab', { name: '2D Plan' }).click();

  // Focus the cuelist (Cuelists pool), so the Cue Sheet shows the service.
  await page.getByRole('button', { name: /Cuelist 1 Service/ }).click();
  await expect(page.locator('[role="row"][data-number="10"]')).toBeVisible();
  await expect(page.getByLabel('2D plan of the stage')).toBeVisible();
  const readout = page.getByTestId('plan-fixture-state');
  await expect(readout.locator('li')).toHaveCount(20);

  // ---- Live: run the service with GO and check the output -----------------------------------
  // Nothing is running yet: every fixture of the plan is dark.
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-lit', 'false');

  await go(client, cuelistId); // cue 1 (blocked)
  const frame1 = await readUniverse(page);
  expectClose(slots(frame1, 1, 8), eight(51));
  expectClose(slots(frame1, PAR_BASE, 4), [51, 255, 153, 51]);
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.2');
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '0.2');
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-color', /^#ff[0-9a-f]{4}$/);

  await go(client, cuelistId); // cue 2 (blocked)
  const frame2 = await readUniverse(page);
  expectClose(slots(frame2, 1, 8), eight(255));
  expectClose(slots(frame2, PAR_BASE, 4), [204, 255, 102, 0]);
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '0.8');
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '1');

  await go(client, cuelistId); // cue 3 (tracking): pars blue, moving heads up
  const frame3 = await readUniverse(page);
  expectClose(slots(frame3, 1, 8), eight(255)); // tracked from cue 2
  expectClose(slots(frame3, PAR_BASE, 4), [255, 0, 51, 255]);
  expectClose(slots(frame3, MOVER_BASE, 6), [64, 191, 255, 255, 255, 255]);
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-pan', '0.25');
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-tilt', '0.75');
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-lit', 'true');
  await shot(page, 'plan-live');

  await go(client, cuelistId); // cue 4 (tracking): dimmers down, movers re-aim
  const frame4 = await readUniverse(page);
  expectClose(slots(frame4, 1, 8), eight(153));
  expectClose(slots(frame4, PAR_BASE, 4), [255, 0, 51, 255]); // tracked from cue 3
  expectClose(slots(frame4, MOVER_BASE, 6), [191, 153, 255, 255, 255, 255]);

  await go(client, cuelistId); // cue 5 -> cue 6 follows
  const frame6 = await readUniverse(page);
  expectClose(slots(frame6, 1, 8), eight(102));
  expectClose(slots(frame6, PAR_BASE, 4), [102, 255, 153, 51]); // cue 5 colour, cue 6 level
  expectClose(slots(frame6, MOVER_BASE + 2, 1), [0]);
  expect(await activeCue(client)).toBe('6');

  // ---- Preview: focus other cues; the plan shows them, the output stays put -----------------
  const outputBefore = await readUniverse(page);
  expect(outputBefore).toEqual(frame6);

  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect(page.getByTestId('plan-preview-badge')).toHaveText('PREVIEW');
  await shot(page, 'plan-preview-empty');

  const cueRow = (n: string) =>
    page.locator(`[role="row"][data-number="${n}"]`).getByRole('gridcell').first();
  const hex = async (name: string): Promise<[number, number, number]> => {
    const value = (await rowOf(page, name).getAttribute('data-color')) ?? '#000000';
    return [1, 3, 5].map((i) => parseInt(value.slice(i, i + 2), 16)) as [number, number, number];
  };

  // Cue 3: blue pars at full, moving heads lit and aimed.
  await cueRow('3').click();
  await expect(page.getByTestId('plan-preview-label')).toHaveText(
    'Preview: Service — Cue 3 Worship 1',
  );
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '1');
  const blue = await hex('Par 9');
  expect(blue[0]).toBeLessThan(16);
  expect(blue[2]).toBeGreaterThan(240);
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-pan', '0.25');
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-lit', 'true');
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '1'); // tracked from cue 2

  // Cue 8: purple pars at 60 %, a different aim.
  await cueRow('8').click();
  await expect(page.getByTestId('plan-preview-label')).toHaveText(
    'Preview: Service — Cue 8 Offering',
  );
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '0.6');
  const purple = await hex('Par 9');
  expect(purple[0]).toBeGreaterThan(purple[1] + 100);
  expect(purple[2]).toBeGreaterThan(240);
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-tilt', '0.8');
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.6');

  // Cue 4 (tracking): pars keep cue 3's blue, the moving heads re-aim.
  await cueRow('4').click();
  await expect(page.getByTestId('plan-preview-label')).toHaveText(
    'Preview: Service — Cue 4 Worship 2',
  );
  await expect(rowOf(page, 'Mover 19')).toHaveAttribute('data-pan', '0.75');
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.6');
  expect((await hex('Par 9'))[2]).toBeGreaterThan(240);
  await shot(page, 'plan-preview');

  // Cue 10 (the one that links back): previewed as itself.
  await cueRow('10').click();
  await expect(page.getByTestId('plan-preview-label')).toHaveText(
    'Preview: Service — Cue 10 Postlude',
  );
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.4');

  // Merged with live: cue 3's look over what the output is doing now.
  await cueRow('3').click();
  await page.getByRole('checkbox', { name: 'Merge with live' }).check();
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '1');
  await page.getByRole('checkbox', { name: 'Merge with live' }).uncheck();

  // Selection still works in Preview.
  await page.getByTestId('plan-canvas-wrap').focus();
  await page.keyboard.press('Control+a');
  await expect(page.getByText('20 selected')).toBeVisible();
  await page.keyboard.press('Escape');

  // The output did not move while any of this happened, and the cuelist is still on cue 6.
  expect(await readUniverse(page)).toEqual(outputBefore);
  expect(await activeCue(client)).toBe('6');

  // ---- Back to Live: the plan follows the running look again --------------------------------
  await page.getByRole('button', { name: 'Live', exact: true }).click();
  await expect(page.getByTestId('plan-preview-badge')).toHaveCount(0);
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.4');
  await expect(rowOf(page, 'Par 9')).toHaveAttribute('data-intensity', '0.4');

  // ---- Finish the service: cues 7-10 and the link back to cue 1 -----------------------------
  for (let n = 7; n <= 10; n++) await go(client, cuelistId);
  const end = await readUniverse(page);
  // Cue 10 links back to cue 1 (once), so the output shows cue 1's look.
  expectClose(slots(end, 1, 8), eight(51));
  expectClose(slots(end, PAR_BASE, 4), [51, 255, 153, 51]);
  await expect(rowOf(page, 'Dim 1')).toHaveAttribute('data-intensity', '0.2');
  expect(await activeCue(client)).toBe('1');
  expect(Object.keys(cueIds)).toHaveLength(10);

  // The other themes.
  for (const [theme, name] of [
    ['Dim (stage)', 'plan-live-dim'],
    ['Light', 'plan-live-light'],
  ] as const) {
    await page.getByRole('button', { name: 'Theme' }).click();
    await page.getByRole('menuitemradio', { name: theme }).click();
    await shot(page, name);
  }
  await page.getByRole('button', { name: 'Theme' }).click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
});
