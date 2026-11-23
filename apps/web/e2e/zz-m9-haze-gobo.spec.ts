import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { BeaconClient } from '@beacon/client';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M9-B1: haze, gobos and the live beam fields (SPEC §16 M9, §10.2).
 *
 * A moving head whose gobo wheel has a picture (a tiny PNG stored with the profile) and a built-in
 * pattern slot. A cue selects the gobo, zoom and prism; the 3D Visualizer shows them in Live
 * (read back from `__beaconViz`, what the three.js objects hold), the venue's haze setting
 * (`venue.scene.update`) drives the haze, and the Haze toggle overrides it for this viewer.
 *
 * Runs on its own server (RealEngine) on E2E_PORT + 6.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 6;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-haze-'));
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
  await page.screenshot({ path: `${SHOTS}/m9b-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

interface Applied {
  number: number;
  intensity: number;
  beamAngleDeg: number;
  iris: number;
  strobeHz: number;
  gobo: string | null;
  goboLoaded: boolean;
  goboRotationDeg: number;
  prism: boolean;
  visible: boolean;
}
interface VizDebug {
  fixtures(): Applied[];
  state(): { haze: number; gobos: { held: string[]; loaded: string[] } };
  renderNow(): void;
  sampleFloorSpot(number: number): [number, number, number, number] | null;
}
type VizWindow = Window & { __beaconViz?: VizDebug };

const applied = (page: Page): Promise<Applied[]> =>
  page.evaluate(() => (window as VizWindow).__beaconViz?.fixtures() ?? []);
const fixtureNo = async (page: Page, number: number): Promise<Applied> => {
  const found = (await applied(page)).find((f) => f.number === number);
  if (!found) throw new Error(`fixture ${number} not in the 3D scene`);
  return found;
};
const vizState = (page: Page) =>
  page.evaluate(() => (window as VizWindow).__beaconViz?.state() ?? null);

/** A zip with stored (uncompressed) entries, enough for the GDTF importer. */
function storedZip(files: Record<string, Uint8Array | string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    parts.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const centralBytes = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBytes, end]);
}

/**
 * An 8x8 PNG: a white ring on a transparent background (the picture of the "Rings" gobo). The
 * decoder reads the alpha as the gobo mask.
 */
function ringPng(): Buffer {
  const size = 8;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - 3.5, y - 3.5);
      const on = d > 1.6 && d < 3.6;
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = raw[i + 1] = raw[i + 2] = 255;
      raw[i + 3] = on ? 255 : 0;
    }
  }
  // zlib "stored" block (no compression) keeps this dependency-free.
  const adler = (() => {
    let a = 1;
    let b = 0;
    for (const byte of raw) {
      a = (a + byte) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  })();
  const header = Buffer.from([0x78, 0x01, 0x01]);
  const len = Buffer.alloc(4);
  len.writeUInt16LE(raw.length, 0);
  len.writeUInt16LE(~raw.length & 0xffff, 2);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(adler, 0);
  const idat = Buffer.concat([header, len, raw, tail]);
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type), data])), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const GDTF = `<?xml version="1.0" encoding="UTF-8"?>
<GDTF DataVersion="1.1"><FixtureType Name="Gobo Spot" Manufacturer="Acme" FixtureTypeID="00000000-0000-0000-0000-0000000000b1" Thumbnail="thumb">
  <Wheels><Wheel Name="Gobo1"><Slot Name="Open"/><Slot Name="Rings" MediaFileName="rings"/></Wheel></Wheels>
  <DMXModes><DMXMode Name="Standard" Geometry="Body"><DMXChannels>
    <DMXChannel Geometry="Body" Offset="1"><LogicalChannel Attribute="Dimmer"><ChannelFunction Attribute="Dimmer" Name="Dimmer" DMXFrom="0/1"/></LogicalChannel></DMXChannel>
    <DMXChannel Geometry="Body" Offset="2"><LogicalChannel Attribute="Gobo1"><ChannelFunction Attribute="Gobo1" Name="Gobo1" DMXFrom="0/1" Wheel="Gobo1"><ChannelSet Name="Open" DMXFrom="0/1" WheelSlotIndex="1"/><ChannelSet Name="Rings" DMXFrom="10/1" WheelSlotIndex="2"/></ChannelFunction></LogicalChannel></DMXChannel>
  </DMXChannels></DMXMode></DMXModes>
  <Revisions><Revision Text="r" Date="2025-01-01T00:00:00" UserID="0"/></Revisions>
  <Geometries><Geometry Name="Body"/></Geometries>
</FixtureType></GDTF>`;

const importSchema = z.object({
  profile: z
    .object({
      id: z.string(),
      modes: z.array(z.object({ id: z.string() }).passthrough()),
      wheels: z.array(
        z
          .object({
            id: z.string(),
            slots: z.array(z.object({ image: z.string().optional() }).passthrough()),
          })
          .passthrough(),
      ),
    })
    .passthrough(),
});
const idList = z.array(z.object({ id: z.string(), name: z.string(), number: z.number() }));
const playbackSchema = z.object({
  cuelists: z.array(z.object({ activeCueNumber: z.string().nullable() })),
});
const raw = (value: number) => ({ kind: 'raw', value });

test.describe.configure({ mode: 'serial' });

test('M9-B1: live zoom, gobo and prism, haze from the venue and the viewer toggle', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Haze Night',
    venueId: venue.id,
  })) as {
    id: string;
  };
  await client.rawCommand('show.open', { showId: show.id });

  // A profile with a picture: import a GDTF (the server keeps the wheel picture for profile.add),
  // then give the profile the channels this test needs (the stored picture stays attached by id).
  const gdtf = storedZip({ 'description.xml': GDTF, 'wheels/rings.png': ringPng() });
  const imported = await client.request('POST', '/library/import', {
    rawBody: gdtf,
    query: { filename: 'gobo-spot.gdtf' },
    schema: importSchema,
  });
  const profile = imported.profile;
  const wheel = profile.wheels[0];
  expect(wheel?.slots[1]?.image).toBe('wheels/rings.png');
  const gobo = (offset: number) => ({
    offset,
    attribute: 'Gobo1',
    resolution: 8,
    default: 0,
    capabilities: [
      {
        id: 'open',
        name: 'Open',
        kind: 'open',
        dmxFrom: 0,
        dmxTo: 9,
        wheelId: wheel?.id,
        slotIndex: 0,
      },
      {
        id: 'rings',
        name: 'Rings',
        kind: 'slot',
        dmxFrom: 10,
        dmxTo: 19,
        wheelId: wheel?.id,
        slotIndex: 1,
      },
      {
        id: 'brk',
        name: 'Breakup',
        kind: 'slot',
        dmxFrom: 20,
        dmxTo: 29,
        wheelId: wheel?.id,
        slotIndex: 2,
      },
    ],
  });
  const channels = [
    { offset: 0, attribute: 'Dimmer' },
    { offset: 1, attribute: 'Pan', resolution: 8 },
    { offset: 2, attribute: 'Tilt', resolution: 8 },
    { offset: 3, attribute: 'Zoom' },
    { offset: 4, attribute: 'ColorAdd_R' },
    { offset: 5, attribute: 'ColorAdd_G' },
    { offset: 6, attribute: 'ColorAdd_B' },
    gobo(7),
    {
      offset: 8,
      attribute: 'Prism1',
      capabilities: [
        { id: 'p0', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
        { id: 'p1', name: '3 facet', kind: 'slot', dmxFrom: 10, dmxTo: 255 },
      ],
    },
  ];
  wheel?.slots.push({ name: 'Breakup' });
  const mode = profile.modes[0] as Record<string, unknown>;
  mode['footprint'] = 9;
  mode['channels'] = channels;
  profile['physical'] = { panRangeDeg: 540, tiltRangeDeg: 270, beamAngleDeg: [8, 40] };
  await client.rawCommand('profile.add', profile);
  await client.rawCommand('fixture.add', {
    profileId: profile.id,
    modeId: (profile.modes[0] as { id: string }).id,
    count: 2,
    name: 'Spot {n}',
    universe: 1,
    startAddress: 1,
    position: { x: -3.5, y: 6, z: 6.5 },
    spacing: { x: 7, y: 0, z: 0 },
  });
  const fixtures = await client.request('GET', '/fixtures', { schema: idList });
  const spots = fixtures.filter((f) => f.name.startsWith('Spot')).map((f) => f.id);
  expect(spots).toHaveLength(2);
  const [withGobo, plain] = spots as [string, string];

  const list = (await client.rawCommand('cuelist.create', { name: 'Looks' })) as { id: string };
  await client.rawCommand('programmer.setMode', { mode: 'blind' });
  const record = async (
    number: string,
    steps: [string[], string, number][],
    name: string,
  ): Promise<void> => {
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
  const base: [string[], string, number][] = [
    [spots, 'Dimmer', 1],
    [spots, 'Pan', 0.5],
    [spots, 'Tilt', 0.5],
    [spots, 'ColorAdd_R', 0.35],
    [spots, 'ColorAdd_G', 0.6],
    [spots, 'ColorAdd_B', 1],
  ];
  await record(
    '1',
    [
      ...base,
      [spots, 'Zoom', 0.25],
      [[withGobo], 'Gobo1', 15 / 255], // Rings (a picture)
      [[plain], 'Gobo1', 0],
      [spots, 'Prism1', 0],
    ],
    'Rings',
  );
  await record(
    '2',
    [
      ...base,
      [spots, 'Zoom', 1],
      [[withGobo], 'Gobo1', 25 / 255], // Breakup (no picture: the built-in pattern)
      [[plain], 'Gobo1', 0],
      [[withGobo], 'Prism1', 100 / 255],
      [[plain], 'Prism1', 0],
    ],
    'Breakup and prism',
  );
  await client.rawCommand('programmer.clear', {});

  // ---- UI --------------------------------------------------------------------------------
  await page.goto('/?vizDebug#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^3D Visualizer/);
  await expect(page.getByTestId('visualizer3d')).toHaveAttribute('data-ready', 'true');
  await expect.poll(async () => (await applied(page)).length).toBe(2);
  // Clear air at first: the venue's default.
  expect((await vizState(page))?.haze).toBe(0);
  await expect(page.getByTestId('viz-toggle-haze')).toHaveAttribute('aria-pressed', 'false');

  // ---- Live: cue 1, a gobo picture, narrow zoom --------------------------------------------
  await client.rawCommand('cuelist.go', { cuelistId: list.id });
  await expect
    .poll(
      async () =>
        (await client.request('GET', '/playback', { schema: playbackSchema })).cuelists[0]
          ?.activeCueNumber,
    )
    .toBe('1');
  await expect
    .poll(async () => (await fixtureNo(page, 1)).intensity, { timeout: 15_000 })
    .toBeCloseTo(1, 2);
  // Zoom 0.25 of 8..40 degrees.
  await expect.poll(async () => (await fixtureNo(page, 1)).beamAngleDeg).toBeCloseTo(16, 0);
  const first = await fixtureNo(page, 1);
  expect(first.gobo).toContain(`/profiles/${profile.id}/resources/`);
  expect(first.gobo).toContain('rings.png');
  await expect.poll(async () => (await fixtureNo(page, 1)).goboLoaded).toBe(true);
  expect((await fixtureNo(page, 1)).prism).toBe(false);
  // The second head has an open gobo.
  const second = await fixtureNo(page, 2);
  expect(second.gobo).toBeNull();
  expect(second.beamAngleDeg).toBeCloseTo(16, 0);
  const held = (await vizState(page))?.gobos;
  expect(held?.held).toHaveLength(1);
  expect(held?.loaded).toHaveLength(1);
  const spot = await page.evaluate(() => (window as VizWindow).__beaconViz?.sampleFloorSpot(1));
  expect(spot).not.toBeNull();
  await page.waitForTimeout(400);
  await shot(page, 'clear-gobo-rings');

  // ---- Haze from the venue (venue.scene.update) --------------------------------------------
  await client.rawCommand('venue.scene.update', { haze: { enabled: true, density: 0.5 } });
  await expect.poll(async () => (await vizState(page))?.haze, { timeout: 10_000 }).toBe(0.5);
  await expect(page.getByTestId('viz-toggle-haze')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(600);
  await shot(page, 'haze-gobo-rings');
  await page.getByTestId('viz-camera-top').click();
  await page.waitForTimeout(600);
  await shot(page, 'haze-top');
  await page.getByTestId('viz-camera-foh').click();

  // ---- Live: cue 2, a built-in pattern, wide zoom, prism ------------------------------------
  await client.rawCommand('cuelist.go', { cuelistId: list.id });
  await expect.poll(async () => (await fixtureNo(page, 1)).prism, { timeout: 15_000 }).toBe(true);
  await expect.poll(async () => (await fixtureNo(page, 1)).beamAngleDeg).toBeCloseTo(40, 0);
  expect((await fixtureNo(page, 1)).gobo).toBe('proc:breakup');
  await expect.poll(async () => (await fixtureNo(page, 1)).goboLoaded).toBe(true);
  expect((await fixtureNo(page, 2)).prism).toBe(false);
  // The picture of cue 1 was released with the gobo.
  await expect.poll(async () => (await vizState(page))?.gobos.held).toEqual(['proc:breakup']);
  await page.waitForTimeout(800);
  await shot(page, 'haze-breakup-prism');
  await page.getByTestId('viz-camera-top').click();
  await page.waitForTimeout(600);
  await shot(page, 'haze-breakup-prism-top');
  await page.getByTestId('viz-camera-foh').click();

  // ---- The viewer's toggle overrides the venue, and is remembered ---------------------------
  await page.getByTestId('viz-toggle-haze').click();
  await expect.poll(async () => (await vizState(page))?.haze).toBe(0);
  await expect(page.getByTestId('visualizer3d')).toHaveAttribute('data-haze', 'false');
  await page.waitForTimeout(300);
  await shot(page, 'clear-breakup-prism');
  await page.reload();
  await expect(page.getByTestId('visualizer3d')).toHaveAttribute('data-ready', 'true');
  await expect.poll(async () => (await vizState(page))?.haze).toBe(0);
  // Turning it on again matches the venue, so the viewer follows the venue again.
  await page.getByTestId('viz-toggle-haze').click();
  await expect.poll(async () => (await vizState(page))?.haze).toBe(0.5);
  await client.rawCommand('venue.scene.update', { haze: { enabled: false, density: 0.5 } });
  await expect.poll(async () => (await vizState(page))?.haze, { timeout: 10_000 }).toBe(0);
});
