import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M6 exit criterion (SPEC §16): "Tempo-locked color chase across a group, recorded in a cue".
 * Seeds 8 RGB pars and a group through the API, then in the browser: builds a red / blue /
 * white chase in the Effects panel (locked to the beat, 360° spread) on the group, sets the
 * tempo to 120 BPM with the tempo controls, records it as a cue and runs it. The DMX output
 * (read from the output WebSocket) must step on the beat, and halve its step rate at 60 BPM.
 * The 2D plan's Live view animates the chase.
 *
 * The shared e2e server runs the FakeEngine, which records effects but does not run them, so
 * this spec boots its own server on the real engine (the worker, fades, effects and tempo) in a
 * temp data directory, on the next port. Skips when the server has no effect library.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 1;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-fx-'));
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

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m6w-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

/** Drag a panel's tab onto the edge of another panel to split the workspace. */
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

/**
 * Watch universe 1 on the output WebSocket for `ms` and return the times (ms since the first
 * frame) at which the color of the fixture at `address` (R, G, B from there) changed.
 */
async function colorChanges(page: Page, address: number, ms: number): Promise<number[]> {
  return page.evaluate(
    ({ address, ms }) =>
      new Promise<number[]>((resolve, reject) => {
        const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${scheme}://${location.host}/api/v1/ws`);
        const changes: number[] = [];
        let start = -1;
        let last = '';
        const fail = setTimeout(() => {
          ws.close();
          reject(new Error('no output frames'));
        }, ms + 5000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', topics: ['output:1'] }));
        ws.onmessage = (message: MessageEvent<string>) => {
          const msg = JSON.parse(message.data) as {
            type: string;
            topic?: string;
            data?: { data: string };
          };
          if (msg.type !== 'event' || msg.topic !== 'output:1' || !msg.data) return;
          const now = performance.now();
          if (start < 0) start = now;
          const bytes = atob(msg.data.data);
          const rgb = [0, 1, 2].map((i) => bytes.charCodeAt(address - 1 + i)).join(',');
          if (last && rgb !== last) changes.push(now - start);
          last = rgb;
          if (now - start >= ms) {
            clearTimeout(fail);
            ws.close();
            resolve(changes);
          }
        };
      }),
    { address, ms },
  );
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? Number.NaN;
};
const intervals = (times: number[]): number[] => times.slice(1).map((t, i) => t - (times[i] ?? 0));

const idList = z.array(z.object({ id: z.string(), name: z.string() }));
const programmerSchema = z.object({
  effects: z.array(
    z.object({
      kind: z.string(),
      colors: z.array(z.unknown()).optional(),
      rate: z.object({ mode: z.string() }).passthrough(),
      phase: z.object({ spreadDeg: z.number() }).passthrough(),
      targets: z.object({ groupId: z.string().optional() }).passthrough(),
    }),
  ),
});
const playbackSchema = z.object({
  tempo: z.object({ bpm: z.number() }),
  cuelists: z.array(z.object({ activeCueNumber: z.string().nullable() })),
});
const cuelistSchema = z.object({
  cues: z.array(z.object({ number: z.string(), effects: z.array(z.unknown()) })),
});

const PAR_BASE = 1; // 8 pars: Dimmer R G B, addresses 1..32

const rowOf = (page: Page, name: string): Locator =>
  page.locator(`li[data-fixture-name="${name}"]`);

test.describe.configure({ mode: 'serial' });

test('M6 exit: tempo-locked color chase across a group, recorded in a cue', async ({ page }) => {
  test.setTimeout(120_000);
  const probe = await fetch(`${BASE}/api/v1/effects`);
  test.skip(probe.status === 404, 'the server has no effect library');

  // ---- Seed: 8 RGB pars in a group, a cuelist ----------------------------------------------
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'FX Hall' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Effects Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const uid = () => crypto.randomUUID();
  const attributes = ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'];
  const par = {
    id: uid(),
    manufacturer: 'Acme',
    model: 'RGB Par',
    shortName: 'RGB Par',
    source: 'user',
    modes: [
      {
        id: uid(),
        name: 'Standard',
        footprint: 4,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  };
  await client.rawCommand('profile.add', par);
  await client.rawCommand('fixture.add', {
    profileId: par.id,
    modeId: par.modes[0]?.id,
    count: 8,
    name: 'Par {n}',
    universe: 1,
    startAddress: PAR_BASE,
    position: { x: -5.25, y: 4, z: 5 },
    spacing: { x: 1.5, y: 0, z: 0 },
  });
  const pars = (await client.request('GET', '/fixtures', { schema: idList })).map((f) => f.id);
  expect(pars).toHaveLength(8);
  const group = (await client.rawCommand('group.create', {
    name: 'Front Pars',
    fixtureIds: pars,
  })) as { id: string };
  const list = (await client.rawCommand('cuelist.create', { name: 'FX' })) as { id: string };

  // ---- UI: the Effects panel builds the chase on the group ----------------------------------
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Effects/);
  await addPanel(page, /^Playback/);
  await addPanel(page, /^2D Plan/);
  await split(page, 'Playback', 'Effects', 'right');
  await split(page, '2D Plan', 'Playback', 'bottom');

  // Select the group (the same Admin user's programmer) and the pars at full.
  await client.rawCommand('selection.set', { groupIds: [group.id] });
  await client.rawCommand('programmer.setAttribute', {
    fixtureIds: pars,
    attribute: 'Dimmer',
    value: { kind: 'raw', value: 1 },
  });
  await page.getByRole('tab', { name: 'Effects' }).click();
  await page.getByRole('button', { name: 'Add effect' }).click();
  await expect(page.getByTestId('fx-target')).toHaveText('Applies to the 8 selected fixtures');

  await page
    .getByRole('group', { name: 'Kind of effect' })
    .getByRole('button', { name: 'Color chase' })
    .click();
  // The new chase is red, blue, locked to the beat with 360° spread; add white.
  await page.getByRole('button', { name: 'Add White' }).click();
  await expect(page.getByRole('spinbutton', { name: 'Spread', exact: true })).toHaveValue('360');
  await shot(page, 'editor-chase');
  await page.getByRole('button', { name: 'Apply to selection' }).click();

  await expect
    .poll(
      async () =>
        (await client.request('GET', '/programmer', { schema: programmerSchema })).effects.length,
    )
    .toBe(1);
  const [effect] = (await client.request('GET', '/programmer', { schema: programmerSchema }))
    .effects;
  expect(effect?.kind).toBe('color-chase');
  expect(effect?.colors).toHaveLength(3);
  expect(effect?.rate['mode']).toBe('tempo');
  expect(effect?.phase.spreadDeg).toBe(360);
  await expect(page.getByTestId('fx-list')).toContainText('Color chase');

  // ---- Tempo 120 from the Playback panel's tempo controls -----------------------------------
  const bpm = page.getByLabel('Tempo in BPM').first();
  await bpm.fill('120');
  await page.getByRole('button', { name: 'Set', exact: true }).first().click();
  await expect
    .poll(
      async () => (await client.request('GET', '/playback', { schema: playbackSchema })).tempo.bpm,
    )
    .toBe(120);
  await expect(page.getByTestId('beat-indicator').first()).toBeVisible();

  // ---- Record, clear, GO: the cue runs the chase on the beat --------------------------------
  await client.rawCommand('cue.record', {
    cuelistId: list.id,
    cueNumber: '1',
    recordMode: 'blocked',
    name: 'Chase',
  });
  const recorded = await client.request('GET', `/cuelists/${list.id}`, { schema: cuelistSchema });
  expect(recorded.cues[0]?.effects).toHaveLength(1);
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('cuelist.go', { cuelistId: list.id });
  await expect
    .poll(
      async () =>
        (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
          ?.activeCueNumber,
    )
    .toBe('1');

  // The cue fades in over 2 s (the effect too); sample once it is in.
  await page.waitForTimeout(2500);
  // 120 BPM, one cycle per beat, 3 colors: a step every 500 / 3 ≈ 167 ms.
  const fast = await colorChanges(page, PAR_BASE + 1, 3000);
  expect(fast.length).toBeGreaterThanOrEqual(12);
  expect(fast.length).toBeLessThanOrEqual(24);
  expect(Math.abs(median(intervals(fast)) - 500 / 3)).toBeLessThan(45);

  // The plan's Live view animates the chase.
  await page.getByRole('tab', { name: '2D Plan' }).click();
  const colors = new Set<string>();
  for (let i = 0; i < 12; i++) {
    colors.add((await rowOf(page, 'Par 1').getAttribute('data-color')) ?? '');
    await page.waitForTimeout(90);
  }
  expect(colors.size).toBeGreaterThanOrEqual(2);
  await shot(page, 'plan-live-chase');

  // ---- 60 BPM halves the step rate ----------------------------------------------------------
  await client.rawCommand('tempo.set', { bpm: 60 });
  const slow = await colorChanges(page, PAR_BASE + 1, 3000);
  expect(slow.length).toBeGreaterThanOrEqual(6);
  expect(slow.length).toBeLessThanOrEqual(12);
  expect(Math.abs(median(intervals(slow)) - 1000 / 3)).toBeLessThan(60);
  const ratio = median(intervals(slow)) / median(intervals(fast));
  expect(ratio).toBeGreaterThan(1.7);
  expect(ratio).toBeLessThan(2.3);
  await page.getByRole('tab', { name: 'Playback' }).click();
  await shot(page, 'playback-tempo');
});

/** The dimmers of the 8 pars (0..255) in every output frame for `ms`. */
async function dimmerFrames(page: Page, ms: number): Promise<number[][]> {
  return page.evaluate(
    ({ base, ms }) =>
      new Promise<number[][]>((resolve, reject) => {
        const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
        const ws = new WebSocket(`${scheme}://${location.host}/api/v1/ws`);
        const frames: number[][] = [];
        let start = -1;
        const fail = setTimeout(() => {
          ws.close();
          reject(new Error('no output frames'));
        }, ms + 5000);
        ws.onopen = () => ws.send(JSON.stringify({ type: 'subscribe', topics: ['output:1'] }));
        ws.onmessage = (message: MessageEvent<string>) => {
          const msg = JSON.parse(message.data) as { topic?: string; data?: { data: string } };
          if (msg.topic !== 'output:1' || !msg.data) return;
          const now = performance.now();
          if (start < 0) start = now;
          const bytes = atob(msg.data.data);
          frames.push(Array.from({ length: 8 }, (_, i) => bytes.charCodeAt(base - 1 + i * 4)));
          if (now - start >= ms) {
            clearTimeout(fail);
            ws.close();
            resolve(frames);
          }
        };
      }),
    { base: PAR_BASE, ms },
  );
}

test('Overlap: the pars take turns, one at a time at 0% and all together at 100%', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const lists = await client.request('GET', '/cuelists', { schema: idList });
  for (const { id } of lists) {
    await client.rawCommand('cuelist.release', { cuelistId: id, timeSec: 0 });
  }
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('tempo.set', { bpm: 60 });
  const pars = (await client.request('GET', '/fixtures', { schema: idList })).map((f) => f.id);

  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Effects/);
  await client.rawCommand('selection.set', { fixtureIds: pars });
  await page.getByRole('button', { name: 'Add effect' }).click();
  await expect(page.getByTestId('fx-target')).toHaveText('Applies to the 8 selected fixtures');
  // An intensity sine from 0% to 100%, half a cycle per beat: a pass over the pars in 2 s.
  await page.getByRole('button', { name: 'Rate ½× of the beat' }).click();
  await page.getByRole('button', { name: 'Overlap', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Overlap' })).toHaveValue('0');
  await expect(page.getByRole('button', { name: 'Per cycle' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await page.getByRole('button', { name: 'Apply to selection' }).click();
  await expect(page.getByTestId('fx-list')).toContainText('Sine');
  await page.waitForTimeout(500);
  await shot(page, 'editor-overlap');

  const lit = (frame: number[]) => frame.filter((v) => v > 0).length;
  const order = (frames: number[][]) => {
    const seen: number[] = [];
    for (const frame of frames) {
      const at = frame.findIndex((v) => v > 127);
      if (at >= 0 && seen.at(-1) !== at) seen.push(at);
    }
    return seen;
  };
  // 0%: never two at once; every par has its turn, in order.
  const single = await dimmerFrames(page, 4500);
  expect(Math.max(...single.map(lit))).toBe(1);
  const turns = order(single);
  expect(new Set(turns).size).toBe(8);
  for (let i = 1; i < turns.length; i++) expect(turns[i]).toBe((turns[i - 1]! + 1) % 8);
  // Two passes and a bit in 4.5 s.
  expect(turns.length).toBeGreaterThanOrEqual(16);
  expect(turns.length).toBeLessThanOrEqual(20);

  // Per fixture: a turn takes the whole 2 s, so 4.5 s sees only two or three pars.
  await page.getByRole('button', { name: 'Per fixture' }).click();
  await page.waitForTimeout(500);
  const slow = await dimmerFrames(page, 4500);
  expect(Math.max(...slow.map(lit))).toBe(1);
  expect(order(slow).length).toBeGreaterThanOrEqual(2);
  expect(order(slow).length).toBeLessThanOrEqual(4);

  // 100%: all together.
  await page.getByRole('slider', { name: 'Overlap' }).fill('100');
  await page.waitForTimeout(700);
  const together = await dimmerFrames(page, 2500);
  expect(together.every((frame) => new Set(frame).size === 1)).toBe(true);
  expect(Math.max(...together.map((frame) => frame[0]!))).toBeGreaterThan(250);
  await client.rawCommand('programmer.clear', {});

  // A spatial effect takes turns by place: per place one turn, all at that place together.
  await expect(page.getByTestId('fx-list')).not.toContainText('Sine');
  await client.rawCommand('selection.set', { fixtureIds: pars });
  await page.getByRole('button', { name: 'Add effect' }).click();
  await page.getByTestId('fx-kinds').getByText('Spatial').click();
  await expect(page.getByRole('spinbutton', { name: 'Width of one cycle' })).toBeVisible();
  await page.getByRole('button', { name: 'Overlap', exact: true }).click();
  await expect(page.getByRole('spinbutton', { name: 'Width of one cycle' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Rate ½× of the beat' }).click();
  await page.getByRole('button', { name: 'Apply to selection' }).click();
  await page.waitForTimeout(500);
  await shot(page, 'editor-overlap-spatial');
  const rig = await client.request('GET', '/fixtures', {
    schema: z.array(z.object({ position: z.object({ x: z.number() }) })),
  });
  const spots = rig.map((f) => f.position.x);
  for (const frame of await dimmerFrames(page, 2500)) {
    const places = spots.filter((_, i) => frame[i]! > 0);
    if (places.length > 0) expect(Math.max(...places) - Math.min(...places)).toBeLessThan(0.11);
  }
  await client.rawCommand('programmer.clear', {});
});
