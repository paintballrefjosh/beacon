import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { venuePlanSchema } from '@beacon/core';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';

/**
 * M9 room model and MVR import (web): upload a GLB through the Room & scene dialog and see the
 * 3D view load it; import a small MVR through the wizard (preview, options, dry run, import)
 * and see the fixtures in Patch and in the 3D view.
 *
 * The 3D view needs WebGL (headless Chromium provides it through SwiftShader). Runs on its own
 * server (FakeEngine) on E2E_PORT + 7.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 7;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-scene-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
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
  await page.screenshot({ path: `${SHOTS}/m9s-${name}.png` });
}

// ---- Test files built by hand ------------------------------------------------------------------

/**
 * A GLB of a box: 10 m wide (x), 3 m tall (y, up) and 8 m deep (z), standing on y = 0 with its
 * footprint centred on the origin. One JSON chunk and one BIN chunk (8 vertices, 12 triangles).
 */
function boxGlb(): Buffer {
  const [w, h, d] = [5, 3, 4];
  const corners = [
    [-w, 0, -d],
    [w, 0, -d],
    [w, h, -d],
    [-w, h, -d],
    [-w, 0, d],
    [w, 0, d],
    [w, h, d],
    [-w, h, d],
  ];
  const triangles = [
    [0, 2, 1],
    [0, 3, 2], // back
    [4, 5, 6],
    [4, 6, 7], // front
    [0, 4, 7],
    [0, 7, 3], // left
    [1, 2, 6],
    [1, 6, 5], // right
    [3, 7, 6],
    [3, 6, 2], // top
    [0, 1, 5],
    [0, 5, 4], // bottom
  ];
  const positions = Buffer.alloc(corners.length * 12);
  corners.flat().forEach((value, index) => positions.writeFloatLE(value, index * 4));
  const indices = Buffer.alloc(triangles.length * 3 * 2);
  triangles.flat().forEach((value, index) => indices.writeUInt16LE(value, index * 2));
  const bin = Buffer.concat([positions, indices]);
  const json = {
    asset: { version: '2.0', generator: 'beacon-e2e' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Box', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [
      {
        pbrMetallicRoughness: {
          baseColorFactor: [0.55, 0.6, 0.7, 1],
          metallicFactor: 0,
          roughnessFactor: 1,
        },
        doubleSided: true,
      },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: corners.length,
        type: 'VEC3',
        min: [-w, 0, -d],
        max: [w, h, d],
      },
      { bufferView: 1, componentType: 5123, count: triangles.length * 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.length, target: 34962 },
      { buffer: 0, byteOffset: positions.length, byteLength: indices.length, target: 34963 },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  const jsonBytes = Buffer.from(JSON.stringify(json));
  const jsonChunk = Buffer.concat([
    jsonBytes,
    Buffer.alloc((4 - (jsonBytes.length % 4)) % 4, 0x20),
  ]);
  const binChunk = Buffer.concat([bin, Buffer.alloc((4 - (bin.length % 4)) % 4)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // "glTF"
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);
  const chunk = (type: number, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(data.length, 0);
    head.writeUInt32LE(type, 4);
    return Buffer.concat([head, data]);
  };
  return Buffer.concat([
    header,
    chunk(0x4e4f534a, jsonChunk), // "JSON"
    chunk(0x004e4942, binChunk), // "BIN\0"
  ]);
}

// fflate is a dependency of @beacon/fixtures; resolve it from there.
interface Fflate {
  zipSync(files: Record<string, Uint8Array>): Uint8Array;
  strToU8(text: string): Uint8Array;
}
const fixturesRequire = createRequire(createRequire(import.meta.url).resolve('@beacon/fixtures'));
const fflate = fixturesRequire('fflate') as Fflate;
const zipSync = (files: Record<string, Uint8Array>) => fflate.zipSync(files);
const strToU8 = (text: string) => fflate.strToU8(text);

const GDTF_SPEC = 'Acme@Beam Spot@1';

/** A minimal GDTF: a dimmer and RGB in one mode. */
function gdtf(): Uint8Array {
  const channel = (offset: number, attribute: string) =>
    `<DMXChannel Geometry="Body" Offset="${offset}"><LogicalChannel Attribute="${attribute}"><ChannelFunction Attribute="${attribute}" Name="${attribute}" DMXFrom="0/1"/></LogicalChannel></DMXChannel>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<GDTF DataVersion="1.1"><FixtureType Name="Beam Spot" Manufacturer="Acme" FixtureTypeID="00000000-0000-0000-0000-0000000000b2">
  <DMXModes><DMXMode Name="Standard" Geometry="Body"><DMXChannels>
    ${channel(1, 'Dimmer')}${channel(2, 'ColorAdd_R')}${channel(3, 'ColorAdd_G')}${channel(4, 'ColorAdd_B')}
  </DMXChannels></DMXMode></DMXModes>
  <Revisions><Revision Text="r" Date="2025-01-01T00:00:00" UserID="0"/></Revisions>
  <Geometries><Geometry Name="Body"/></Geometries>
</FixtureType></GDTF>`;
  return zipSync({ 'description.xml': strToU8(xml) });
}

/**
 * An MVR with four fixtures on one layer, positions in millimeters: the third and the fourth
 * share DMX address 9, so the fourth cannot be patched (a conflict).
 */
function mvr(): Uint8Array {
  const fixture = (n: number, x: number, address: number) => `
    <Fixture uuid="00000000-0000-4000-8000-00000000000${n}" name="Beam ${n}">
      <Matrix>{1,0,0}{0,1,0}{0,0,1}{${x},3000,2500}</Matrix>
      <GDTFSpec>${GDTF_SPEC}</GDTFSpec><GDTFMode>Standard</GDTFMode>
      <Addresses><Address break="0">${address}</Address></Addresses>
      <FixtureID>${100 + n}</FixtureID>
    </Fixture>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<GeneralSceneDescription verMajor="1" verMinor="6"><UserData/>
  <Scene><Layers><Layer uuid="layer-1" name="Lighting"><ChildList>
    ${fixture(1, -3000, 1)}${fixture(2, -1000, 5)}${fixture(3, 1000, 9)}${fixture(4, 3000, 9)}
  </ChildList></Layer></Layers></Scene>
</GeneralSceneDescription>`;
  return zipSync({
    'GeneralSceneDescription.xml': strToU8(xml),
    [`${GDTF_SPEC}.gdtf`]: gdtf(),
  });
}

// ---- Helpers -----------------------------------------------------------------------------------

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

interface VizRoom {
  loaded: boolean;
  name: string | null;
  bbox: { min: number[]; max: number[] } | null;
}
interface VizDebug {
  room(): VizRoom;
  state(): { fixtures: number };
  fixtures(): { number: number; visible: boolean }[];
}
type VizWindow = Window & { __beaconViz?: VizDebug };

const room = (page: Page): Promise<VizRoom | null> =>
  page.evaluate(() => (window as VizWindow).__beaconViz?.room() ?? null);

const fixtureSchema = z.object({
  number: z.number(),
  name: z.string(),
  patch: z.object({ universe: z.number(), address: z.number() }).nullable(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }),
});

test('M9: a room model through the scene dialog, and an MVR through the import wizard', async ({
  page,
}) => {
  test.setTimeout(180_000);

  // ---- Seed: an empty show ------------------------------------------------------------------
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Scene Night',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  expect((await client.venueScene()).model).toBeUndefined();

  // ---- UI -------------------------------------------------------------------------------------
  await page.goto('/?vizDebug#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  await closeAllPanels(page);
  await addPanel(page, /^Patch/);
  await addPanel(page, /^3D Visualizer/);

  const viz = page.getByTestId('visualizer3d');
  await expect(viz).toHaveAttribute('data-ready', 'true');
  // Nothing to draw yet: the empty state offers the MVR import.
  await expect(page.getByTestId('visualizer3d-empty')).toBeVisible();
  await expect(page.getByTestId('viz-import-mvr')).toBeVisible();
  await shot(page, 'empty-3d');

  // ---- Room model ----------------------------------------------------------------------------
  await page.getByTestId('viz-scene-open').click();
  const dialog = page.getByTestId('scene-dialog');
  await expect(dialog).toBeVisible();
  await shot(page, 'scene-dialog-empty');

  // A file Beacon cannot use is refused in plain language, without a request.
  await page.getByTestId('scene-model-file').setInputFiles({
    name: 'room.obj',
    mimeType: 'text/plain',
    buffer: Buffer.from('v 0 0 0'),
  });
  await expect(page.getByTestId('scene-upload-error')).toContainText('.glb or .gltf');
  await shot(page, 'scene-upload-error');

  // Centimeters and Z-up are not what the box uses, but the upload carries what was chosen and
  // both stay editable on the placed model.
  await page.getByTestId('scene-units').selectOption('cm');
  await page.getByTestId('scene-upaxis').selectOption('z');
  await page.getByTestId('scene-model-file').setInputFiles({
    name: 'box.glb',
    mimeType: 'model/gltf-binary',
    buffer: boxGlb(),
  });
  await expect(page.getByTestId('scene-name')).toHaveValue('box.glb');
  await expect(page.getByTestId('scene-upload-error')).toHaveCount(0);
  const uploaded = await client.venueScene();
  expect(uploaded.model).toMatchObject({ name: 'box.glb', units: 'cm', upAxis: 'z' });

  // The 3D view loaded it: its box (in file coordinates) is the one built above.
  await expect.poll(async () => (await room(page))?.loaded, { timeout: 15_000 }).toBe(true);
  expect(await room(page)).toEqual({
    loaded: true,
    name: 'box.glb',
    bbox: { min: [-5, 0, -4], max: [5, 3, 4] },
  });

  // Back to what the file really is: meters, Y-up. Edits apply live and are saved.
  await page.getByTestId('scene-units').selectOption('m');
  await page.getByTestId('scene-upaxis').selectOption('y');
  await expect(page.getByTestId('scene-size')).toContainText('10 × 8 × 3 m');
  await expect
    .poll(async () => (await client.venueScene()).model)
    .toMatchObject({ units: 'm', upAxis: 'y' });

  await page.getByTestId('scene-pos-x').fill('2');
  await page.getByTestId('scene-pos-y').fill('-3');
  await expect
    .poll(async () => (await client.venueScene()).model?.position)
    .toEqual({ x: 2, y: -3, z: 0 });

  // Fit model to stage: floor at 0, middle over the middle of the stage.
  const plan = await client.request('GET', '/plan', { schema: venuePlanSchema });
  await page.getByTestId('scene-fit').click();
  await expect
    .poll(async () => (await client.venueScene()).model?.position)
    .toEqual({ x: 0, y: plan.depthM / 2, z: 0 });

  // Haze and floor.
  await page.getByTestId('scene-haze-enabled').check();
  await page.getByTestId('scene-haze-density').fill('0.6');
  await page.getByTestId('scene-floor-color').fill('#1a3a5c');
  await expect
    .poll(async () => {
      const scene = await client.venueScene();
      return [scene.haze, scene.floor.color];
    })
    .toEqual([{ enabled: true, density: 0.6 }, '#1a3a5c']);
  await shot(page, 'scene-dialog');

  // Remove asks first.
  await page.getByTestId('scene-remove').click();
  await expect(page.getByRole('dialog', { name: 'Remove the room model?' })).toBeVisible();
  await shot(page, 'scene-remove-confirm');
  await page
    .getByRole('dialog', { name: 'Remove the room model?' })
    .getByRole('button', { name: 'Cancel' })
    .click();
  expect((await client.venueScene()).model).toBeDefined();

  await page.getByTestId('scene-done').click();
  await expect(page.getByTestId('viz-room-name')).toContainText('box.glb');
  await shot(page, '3d-room-empty-rig');

  // ---- MVR import ----------------------------------------------------------------------------
  await page.getByRole('tab', { name: 'Patch' }).click();
  await page.getByTestId('patch-import-mvr').click();
  const wizard = page.getByTestId('mvr-dialog');
  await expect(wizard).toBeVisible();
  await shot(page, 'mvr-choose');
  await page.getByTestId('mvr-file').setInputFiles({
    name: 'rig.mvr',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(mvr()),
  });

  // The preview: four fixtures, the profile comes from the file, one patch conflict.
  await expect(page.getByTestId('mvr-table')).toBeVisible();
  for (const number of [101, 102, 103, 104]) {
    await expect(page.getByTestId(`mvr-profile-${number}`)).toHaveAttribute(
      'data-status',
      'imported',
    );
  }
  await expect(page.getByTestId('mvr-row-104')).toHaveAttribute('data-conflict', 'true');
  await expect(page.getByTestId('mvr-conflict-104')).toBeVisible();
  await expect(page.getByTestId('mvr-row-103')).not.toHaveAttribute('data-conflict', 'true');
  await expect(page.getByTestId('mvr-summary')).toContainText('4 to add');
  await shot(page, 'mvr-preview');

  // Changing an option re-runs the dry run: renumbered from 500.
  await page.getByTestId('mvr-renumber').check();
  await page.getByTestId('mvr-start').fill('500');
  await expect(page.getByTestId('mvr-row-500')).toBeVisible();
  await expect(page.getByTestId('mvr-row-503')).toBeVisible();
  await expect(page.getByTestId('mvr-row-101')).toHaveCount(0);
  await shot(page, 'mvr-options');
  // The dry run changed nothing.
  expect(await client.request('GET', '/fixtures', { schema: z.array(fixtureSchema) })).toHaveLength(
    0,
  );

  await page.getByTestId('mvr-import').click();
  await expect(page.getByTestId('mvr-done')).toBeVisible();
  await expect(page.getByTestId('mvr-done-created')).toContainText('4 fixtures created');
  await shot(page, 'mvr-done');

  const fixtures = await client.request('GET', '/fixtures', { schema: z.array(fixtureSchema) });
  expect(fixtures.map((f) => f.number)).toEqual([500, 501, 502, 503]);
  expect(fixtures[0]).toMatchObject({
    name: 'Beam 1',
    patch: { universe: 1, address: 1 },
    position: { x: -3, y: 3, z: 2.5 },
  });
  // The conflicting one came in unpatched, the others at the file's addresses.
  expect(fixtures.map((f) => f.patch?.address ?? null)).toEqual([1, 5, 9, null]);

  // Open 3D view: the four fixtures are drawn, inside the room.
  await page.getByTestId('mvr-open-3d').click();
  await expect(page.getByTestId('mvr-dialog')).toHaveCount(0);
  await expect(page.getByTestId('visualizer3d-summary')).toHaveText('4 fixtures, 0 on');
  await expect
    .poll(async () =>
      page.evaluate(() => (window as VizWindow).__beaconViz?.fixtures().length ?? 0),
    )
    .toBe(4);
  await expect(page.getByTestId('visualizer3d-empty')).toHaveCount(0);
  await expect.poll(async () => (await room(page))?.loaded).toBe(true);
  await page.getByTestId('viz-camera-frame').click();
  await shot(page, '3d-imported');

  // The same fixtures are in Patch.
  await page.getByRole('tab', { name: 'Patch' }).click();
  await page.getByTestId('patch-view-toggle').getByRole('button', { name: 'List' }).click();
  await expect(page.getByText('Beam 3')).toBeVisible();
  await expect(page.getByText('Beam 4')).toBeVisible();
  await shot(page, 'patch-imported');

  // Importing the same file again adds nothing: its fixtures are recognised.
  await page.getByTestId('patch-import-mvr').click();
  await page.getByTestId('mvr-file').setInputFiles({
    name: 'rig.mvr',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(mvr()),
  });
  await expect(page.getByTestId('mvr-table')).toBeVisible();
  await expect(page.getByTestId('mvr-summary')).toContainText('0 to add');
  await expect(page.getByTestId('mvr-import')).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();

  // A tablet-sized window: the dialogs still fit.
  await page.setViewportSize({ width: 700, height: 900 });
  await page.getByRole('tab', { name: '3D Visualizer' }).click();
  await page.getByTestId('viz-scene-open').click();
  await expect(page.getByTestId('scene-dialog')).toBeVisible();
  await shot(page, 'scene-dialog-narrow');
  await page.getByTestId('scene-done').click();
  await page.getByRole('tab', { name: 'Patch' }).click();
  await page.getByTestId('patch-import-mvr').click();
  await page.getByTestId('mvr-file').setInputFiles({
    name: 'rig.mvr',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(mvr()),
  });
  await expect(page.getByTestId('mvr-table')).toBeVisible();
  await shot(page, 'mvr-preview-narrow');
});
