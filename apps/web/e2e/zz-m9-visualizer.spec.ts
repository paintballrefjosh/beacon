import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { cuelistTab, dockTab } from './dock.js';
import { setTheme } from './menu.js';

/**
 * M9 exit criterion (SPEC §16): "Room render matches a programmed cue in Live and Preview."
 *
 * Seeds 6 RGB PARs and 2 moving heads at real positions and a cuelist with two cues:
 *  - cue 1: PARs red 100 %, movers aimed stage left (pan 90 degrees, tilt 30), narrow zoom;
 *  - cue 2: PARs blue 50 %, movers straight down, wide zoom.
 * In the 3D Visualizer: GO cue 1 and the debug state (what the three.js objects hold) and a
 * pixel sampled at a PAR's floor spot match; focus cue 2 in the Cue Sheet in Preview and the
 * render changes while the DMX output stays on cue 1; Live shows cue 1 again.
 *
 * The 3D view needs WebGL. Headless Chromium provides it through SwiftShader.
 * Runs on its own server (RealEngine) on E2E_PORT + 5.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 5;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-viz-'));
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
  await page.screenshot({ path: `${SHOTS}/m9-${name}.png` });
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
  const from = await dockTab(page, tab).first().boundingBox();
  const to = await page
    .locator('.dv-groupview')
    .filter({ has: dockTab(page, target) })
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

interface Applied {
  number: number;
  intensity: number;
  color: [number, number, number];
  panDeg: number;
  tiltDeg: number;
  beamAngleDeg: number;
  visible: boolean;
  selected: boolean;
}
interface VizDebug {
  fixtures(): Applied[];
  state(): { mode: string; fixtures: number; lit: number; frames: number };
  renderNow(): void;
  sampleFloorSpot(number: number): [number, number, number, number] | null;
  screenPosition(number: number): { x: number; y: number } | null;
  stats(): { calls: number; triangles: number; frames: number };
}
type VizWindow = Window & { __beaconViz?: VizDebug };

const applied = (page: Page): Promise<Applied[]> =>
  page.evaluate(() => (window as VizWindow).__beaconViz?.fixtures() ?? []);
const sample = (page: Page, number: number) =>
  page.evaluate((n) => (window as VizWindow).__beaconViz?.sampleFloorSpot(n) ?? null, number);
const fixtureNo = async (page: Page, number: number): Promise<Applied> => {
  const found = (await applied(page)).find((f) => f.number === number);
  if (!found) throw new Error(`fixture ${number} not in the 3D scene`);
  return found;
};

const outputSchema = z.object({ values: z.array(z.number()) });
const idList = z.array(z.object({ id: z.string(), name: z.string(), number: z.number() }));
const playbackSchema = z.object({
  cuelists: z.array(z.object({ activeCueNumber: z.string().nullable() })),
});
const raw = (value: number) => ({ kind: 'raw', value });

// DMX: 6 PARs (Dimmer R G B) from 1, 2 movers (Dimmer Pan Tilt Zoom R G B) from 101.
const PAR_BASE = 1;
const MOVER_BASE = 101;
const PARS = [1, 2, 3, 4, 5, 6];
const MOVERS = [7, 8];

const isNear = (actual: number, expected: number, tolerance: number) =>
  Math.abs(actual - expected) <= tolerance;

test.describe.configure({ mode: 'serial' });

test('M9 exit: the 3D room render matches a programmed cue in Live and Preview', async ({
  page,
}) => {
  test.setTimeout(180_000);

  // ---- Seed ---------------------------------------------------------------------------------
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Visualizer Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const uid = () => crypto.randomUUID();
  const profile = (name: string, attributes: string[], physical?: Record<string, unknown>) => ({
    id: uid(),
    manufacturer: 'Acme',
    model: name,
    shortName: name,
    source: 'user',
    ...(physical ? { physical } : {}),
    modes: [
      {
        id: uid(),
        name: 'Standard',
        footprint: attributes.length,
        channels: attributes.map((attribute, offset) => ({ offset, attribute })),
      },
    ],
  });
  const par = profile('LED Par', ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'], {
    beamAngleDeg: [30, 30],
  });
  const mover = profile(
    'Spot 250',
    ['Dimmer', 'Pan', 'Tilt', 'Zoom', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'],
    { panRangeDeg: 540, tiltRangeDeg: 270, beamAngleDeg: [8, 40] },
  );
  for (const p of [par, mover]) await client.rawCommand('profile.add', p);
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
  await add(par, 6, 'Par {n}', PAR_BASE, { x: -7.5, y: 3.5, z: 6 }, { x: 3, y: 0, z: 0 });
  await add(mover, 2, 'Mover {n}', MOVER_BASE, { x: -4, y: 8, z: 6.5 }, { x: 8, y: 0, z: 0 });
  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const ids = (prefix: string) =>
    fixtures.filter((f) => f.name.startsWith(prefix)).map((f) => f.id);
  const pars = ids('Par');
  const movers = ids('Mover');
  expect([pars.length, movers.length]).toEqual([6, 2]);
  // Fixture numbers follow the patch order: PARs 1-6, movers 7-8.
  expect(fixtures.map((f) => f.number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

  const list = (await client.rawCommand('cuelist.create', { name: 'Looks' })) as { id: string };
  await client.rawCommand('programmer.setMode', { mode: 'blind' });
  const record = async (number: string, name: string, steps: [string[], string, number][]) => {
    for (const [fixtureIds, attribute, value] of steps) {
      await client.rawCommand('programmer.setAttribute', {
        fixtureIds,
        attribute,
        value: raw(value),
      });
    }
    await client.rawCommand('cue.record', {
      cuelistId: list.id,
      cueNumber: number,
      recordMode: 'blocked',
      name,
    });
  };
  const white: [string[], string, number][] = [
    [movers, 'Dimmer', 1],
    [movers, 'ColorAdd_R', 1],
    [movers, 'ColorAdd_G', 1],
    [movers, 'ColorAdd_B', 1],
  ];
  await record('1', 'Red wash', [
    [pars, 'Dimmer', 1],
    [pars, 'ColorAdd_R', 1],
    [pars, 'ColorAdd_G', 0],
    [pars, 'ColorAdd_B', 0],
    ...white,
    [movers, 'Pan', 0.5 + 90 / 540], // 90 degrees: stage left (+x)
    [movers, 'Tilt', 0.5 + 30 / 270], // 30 degrees off vertical
    [movers, 'Zoom', 0],
  ]);
  await record('2', 'Blue half', [
    [pars, 'Dimmer', 0.5],
    [pars, 'ColorAdd_R', 0],
    [pars, 'ColorAdd_G', 0],
    [pars, 'ColorAdd_B', 1],
    ...white,
    [movers, 'Pan', 0.5],
    [movers, 'Tilt', 0.5], // straight down
    [movers, 'Zoom', 1], // wide
  ]);
  await client.rawCommand('programmer.clear', {});
  await client.rawCommand('programmer.setMode', { mode: 'live' }).catch(() => undefined);

  // ---- UI: the 3D Visualizer beside the Cue Sheet -------------------------------------------
  await page.goto('/?vizDebug#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^3D Visualizer/);
  await addPanel(page, /^Cuelists/);
  await expect(dockTab(page, 'Looks')).toBeVisible();
  await split(page, 'Looks', '3D Visualizer', 'right');
  await page.getByRole('tab', { name: '3D Visualizer' }).click();

  // A cuelist tab previews its first cue, so look at the output from the Live tab first.
  await cuelistTab(page, 'Live').click();
  const root = page.getByTestId('visualizer3d');
  await expect(root).toHaveAttribute('data-ready', 'true');
  await expect(page.getByTestId('visualizer3d-summary')).toHaveText('8 fixtures, 0 on');
  await expect.poll(async () => (await applied(page)).length).toBe(8);
  await shot(page, 'live-dark-idle');

  // Focus the cuelist so the Cue Sheet (and Preview) know which cues exist.
  await cuelistTab(page, 'Looks').click();
  await expect(page.locator('[role="row"][data-number="2"]')).toBeVisible();
  // The cuelist tab shows its first cue; the Live section looks at the output.
  await cuelistTab(page, 'Live').click();
  await expect(page.getByTestId('viz-view-label')).toHaveText('On stage');

  // ---- Live: GO cue 1 -----------------------------------------------------------------------
  await client.rawCommand('cuelist.go', { cuelistId: list.id });
  await expect
    .poll(
      async () =>
        (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
          ?.activeCueNumber,
    )
    .toBe('1');
  // The cue fades in; the render settles on the programmed look.
  await expect
    .poll(async () => (await fixtureNo(page, 1)).intensity, { timeout: 15_000 })
    .toBeCloseTo(1, 2);
  // Every fixture arrives in its own time (the heads ease toward their aim): wait for the look.
  await expect(async () => {
    for (const n of PARS) {
      const f = await fixtureNo(page, n);
      expect(f.visible).toBe(true);
      expect(f.intensity).toBeCloseTo(1, 2);
      expect(f.color[0]).toBeGreaterThan(0.95);
      expect(f.color[1]).toBeLessThan(0.05);
      expect(f.color[2]).toBeLessThan(0.05);
      expect(f.beamAngleDeg).toBeCloseTo(30, 1);
    }
    for (const n of MOVERS) {
      const f = await fixtureNo(page, n);
      expect(f.visible).toBe(true);
      expect(f.panDeg).toBeCloseTo(90, 0);
      expect(f.tiltDeg).toBeCloseTo(30, 0);
    }
  }).toPass({ timeout: 15_000 });
  await expect(page.getByTestId('visualizer3d-summary')).toHaveText('8 fixtures, 8 on');
  const redSpot = await sample(page, 1);
  expect(redSpot).not.toBeNull();
  expect(redSpot?.[0] ?? 0).toBeGreaterThan(150);
  // The rest is the lit stage deck itself (about 40 of each color).
  expect(redSpot?.[1] ?? 255).toBeLessThan(60);
  expect(redSpot?.[2] ?? 255).toBeLessThan(60);
  await shot(page, 'live-dark-cue1-foh');

  // The DMX output is cue 1: PAR dimmer + red full, mover aimed.
  const readOutput = async () =>
    (await client.request('GET', '/outputs/1/values', { schema: outputSchema })).values;
  const live = await readOutput();
  expect(live.slice(PAR_BASE - 1, PAR_BASE + 3)).toEqual([255, 255, 0, 0]);
  // Mover: dimmer full, pan 90 degrees of 540 (value 2/3), tilt 30 degrees of 270 (value 0.61).
  expect(isNear(live[MOVER_BASE - 1] ?? 0, 255, 1)).toBe(true);
  expect(isNear(live[MOVER_BASE] ?? 0, Math.round((0.5 + 90 / 540) * 255), 1)).toBe(true);
  expect(isNear(live[MOVER_BASE + 1] ?? 0, Math.round((0.5 + 30 / 270) * 255), 1)).toBe(true);

  // ---- Preview: focus cue 2 without GO --------------------------------------------------------
  await cuelistTab(page, 'Looks').click();
  await page.locator('[role="row"][data-number="2"]').getByRole('gridcell').first().click();
  await expect(page.getByTestId('viz-view-label')).toHaveText(
    'Cue 2 Blue half · Looks — not on stage',
  );
  await expect
    .poll(async () => (await fixtureNo(page, 1)).intensity, { timeout: 15_000 })
    .toBeCloseTo(0.5, 2);
  await expect(async () => {
    for (const n of PARS) {
      const f = await fixtureNo(page, n);
      expect(f.color[0]).toBeLessThan(0.05);
      expect(f.color[2]).toBeGreaterThan(0.95);
      expect(f.intensity).toBeCloseTo(0.5, 2);
    }
  }).toPass({ timeout: 15_000 });
  await expect.poll(async () => (await fixtureNo(page, 7)).beamAngleDeg).toBeCloseTo(40, 0);
  for (const n of MOVERS) {
    // The heads ease toward the previewed aim, so wait for them to settle.
    await expect.poll(async () => (await fixtureNo(page, n)).panDeg).toBeCloseTo(0, 0);
    await expect.poll(async () => (await fixtureNo(page, n)).tiltDeg).toBeCloseTo(0, 0);
    expect((await fixtureNo(page, n)).visible).toBe(true);
  }
  const blueSpot = await sample(page, 1);
  expect(blueSpot).not.toBeNull();
  expect(blueSpot?.[2] ?? 0).toBeGreaterThan(80);
  expect(blueSpot?.[2] ?? 0).toBeLessThan(redSpot?.[0] ?? 0); // 50 % is dimmer than 100 %
  expect(blueSpot?.[0] ?? 255).toBeLessThan(60);
  await shot(page, 'preview-dark-cue2-foh');

  // Preview changed nothing on the output.
  expect(await readOutput()).toEqual(live);
  expect(
    (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
      ?.activeCueNumber,
  ).toBe('1');

  // Camera presets: the top view of the preview.
  await page.getByTestId('viz-camera-top').click();
  await page.waitForTimeout(500);
  await shot(page, 'preview-dark-cue2-top');

  // ---- Back to Live: cue 1 again -----------------------------------------------------------
  await page.getByRole('tablist', { name: 'Cuelists' }).getByRole('tab', { name: 'Live' }).click();
  await expect(page.getByTestId('viz-view-label')).toHaveText('On stage');
  await expect
    .poll(async () => (await fixtureNo(page, 1)).color[0], { timeout: 15_000 })
    .toBeGreaterThan(0.95);
  await expect.poll(async () => (await fixtureNo(page, 1)).intensity).toBeCloseTo(1, 2);
  await expect.poll(async () => (await fixtureNo(page, 7)).panDeg).toBeCloseTo(90, 0);
  await page.getByTestId('viz-camera-top').click();
  await page.waitForTimeout(500);
  await shot(page, 'live-dark-cue1-top');
  await page.getByTestId('viz-camera-stageLeft').click();
  await page.waitForTimeout(500);
  await shot(page, 'live-dark-cue1-stage-left');
  await page.getByTestId('viz-camera-foh').click();

  // ---- Selection: a click on a fixture selects it, Shift adds, empty space clears ------------
  const positionOf = (number: number) =>
    page.evaluate((n) => (window as VizWindow).__beaconViz?.screenPosition(n) ?? null, number);
  const click = async (number: number, modifiers: ('Shift' | 'Control')[] = []) => {
    // The camera may still be moving to its preset: aim once the fixture holds still.
    let at = await positionOf(number);
    await expect(async () => {
      const before = at;
      await page.waitForTimeout(100);
      at = await positionOf(number);
      expect(at).toEqual(before);
    }).toPass({ timeout: 15_000 });
    if (!at) throw new Error(`fixture ${number} is off screen`);
    for (const key of modifiers) await page.keyboard.down(key);
    await page.mouse.click(at.x, at.y);
    for (const key of modifiers) await page.keyboard.up(key);
  };
  const selected = async () => (await applied(page)).filter((f) => f.selected).map((f) => f.number);
  await click(3);
  await expect.poll(selected).toEqual([3]);
  await click(5, ['Shift']);
  await expect.poll(selected).toEqual([3, 5]);
  await click(5, ['Shift']);
  await expect.poll(selected).toEqual([3]);
  await page.getByTestId('visualizer3d-canvas').click({ position: { x: 6, y: 6 } });
  await expect.poll(selected).toEqual([]);
  await click(7);
  await expect.poll(selected).toEqual([7]);
  await shot(page, 'live-dark-selected');

  // ---- Themes ----------------------------------------------------------------------------
  for (const [theme, name] of [
    ['Dim (stage)', 'live-dim-cue1-foh'],
    ['Light', 'live-light-cue1-foh'],
  ] as const) {
    await setTheme(page, theme);
    await page.waitForTimeout(300);
    await shot(page, name);
  }
  await setTheme(page, 'Dark');

  const stats = await page.evaluate(() => (window as VizWindow).__beaconViz?.stats());
  expect(stats?.frames ?? 0).toBeGreaterThan(0);
});
