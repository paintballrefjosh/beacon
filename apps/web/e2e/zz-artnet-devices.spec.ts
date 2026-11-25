import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeArtnetNetwork, FakeEngine, createServer } from '@beacon/server';
import type { FakeArtnetNode } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dockTab } from './dock.js';
import { pickMenuItem } from './menu.js';

/**
 * Art-Net Devices (SPEC 8.1.1): a fake Art-Net network with three nodes (one in order, one set
 * to another universe than the one Beacon sends it, one that goes offline) behind the server's
 * Art-Net socket, so no real packet leaves the machine. The panel is a tab next to the Library on
 * the Patch page and an item of the Setup menu; it lists the devices and their ports, flags the
 * mismatches, and the one-click fix programs the node (after a confirmation) or changes what
 * Beacon sends. Screenshots (dark and light, 1366x768) when E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 14.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 14;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;
let nodes: { ok: FakeArtnetNode; mismatched: FakeArtnetNode; leaving: FakeArtnetNode };

test.beforeAll(async () => {
  const fake = new FakeArtnetNetwork('10.0.0.2');
  nodes = {
    ok: await fake.addNode({
      address: '10.0.0.5',
      mac: 'aa:bb:cc:00:00:05',
      shortName: 'Stage Box',
      longName: 'Stage left DMX box',
      estaManufacturer: 0x454e,
      remoteConfig: 'network',
      outputs: [0, 1],
    }),
    mismatched: await fake.addNode({
      address: '10.0.0.6',
      mac: 'aa:bb:cc:00:00:06',
      shortName: 'FOH Box',
      longName: 'Front of house node',
      estaManufacturer: 0x6574,
      remoteConfig: 'network',
      outputs: [4],
    }),
    leaving: await fake.addNode({
      address: '10.0.0.7',
      mac: 'aa:bb:cc:00:00:07',
      shortName: 'Balcony',
      remoteConfig: 'panel',
      outputs: [5],
    }),
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-artnet-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
    network: {
      listInterfaces: () => [
        {
          name: 'eth0',
          address: '10.0.0.2',
          netmask: '255.255.255.0',
          broadcast: '10.0.0.255',
          cidr: 24,
          mac: '00:11:22:33:44:55',
          internal: false,
        },
      ],
      discoverArtNetNodes: () => Promise.resolve([]),
    },
    hardware: {
      artnetSocket: fake.createSocket,
      artnetDevices: {
        pollIntervalMs: 500,
        settleMs: 200,
        verifyMs: 2000,
        offlineAfterMissedPolls: 3,
      },
    },
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: { kind: 'pin', secret: '2468' },
  });
  await server.listen();
  stopServer = async () => {
    await server.close();
    await fake.stop();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE, viewport: { width: 1366, height: 768 } });
test.describe.configure({ mode: 'serial' });

async function shots(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  const theme = (value: string) =>
    page.evaluate((v) => {
      document.documentElement.dataset['theme'] = v;
    }, value);
  for (const value of ['dark', 'light']) {
    await theme(value);
    await page.screenshot({ path: `${SHOTS}/artnet-${name}-${value}.png` });
  }
  await theme('dark');
}

async function signIn(page: Page, name: string, pin: string, hash = '/'): Promise<void> {
  await page.goto(hash);
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
}

const universe = (page: Page, mac: string, port: number) =>
  page.getByTestId(`artnet-port-${mac}-${port}-output`);

test('lists the devices, flags the mismatch, and fixes it by programming the node', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const venue = (await admin.rawCommand('venue.create', { name: 'Art-Net Hall' })) as {
    id: string;
  };
  const show = (await admin.rawCommand('show.create', {
    name: 'Art-Net Show',
    venueId: venue.id,
  })) as { id: string };
  await admin.rawCommand('show.open', { showId: show.id });
  // Universes 1 and 2 go to the Stage Box (Port-Addresses 0 and 1: in order). Universe 3 goes to
  // the FOH Box, whose port listens to Port-Address 4 (universe 5): a mismatch. Universe 6 goes
  // to the Balcony node, which is switched off below.
  const unicast = (address: string) => ({
    protocol: 'artnet' as const,
    mode: 'unicast' as const,
    unicastAddresses: [address],
  });
  await admin.putOutputs({
    frameRateHz: 44,
    universes: [
      { universe: 1, enabled: true, outputs: [unicast('10.0.0.5')] },
      { universe: 2, enabled: true, outputs: [unicast('10.0.0.5')] },
      { universe: 3, enabled: true, outputs: [unicast('10.0.0.6')] },
      { universe: 6, enabled: true, outputs: [unicast('10.0.0.7')] },
    ],
  } as never);

  await signIn(page, 'Admin', '1234', '/#/patch');
  // The panel is an inactive tab next to the Library.
  await expect(dockTab(page, 'Library')).toBeVisible();
  await dockTab(page, 'Art-Net Devices').click();
  const panel = page.getByTestId('artnet-panel');
  await expect(panel).toBeVisible();

  // All three nodes answer; then the Balcony node is switched off and goes offline.
  await expect(page.getByTestId('artnet-device-aa:bb:cc:00:00:05')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByTestId('artnet-device-aa:bb:cc:00:00:06')).toBeVisible();
  await expect(page.getByTestId('artnet-device-aa:bb:cc:00:00:07')).toBeVisible();
  nodes.leaving.online = false;
  await expect(
    page.getByTestId('artnet-device-aa:bb:cc:00:00:07').getByRole('img', { name: 'Offline' }),
  ).toBeVisible({ timeout: 15_000 });

  // The Stage Box is in order: both ports show what Beacon sends.
  await expect(universe(page, 'aa:bb:cc:00:00:05', 1)).toContainText('Beacon universe 1 (unicast)');
  await expect(universe(page, 'aa:bb:cc:00:00:05', 2)).toContainText('Beacon universe 2 (unicast)');
  // The FOH Box listens to universe 5 and Beacon sends it universe 3.
  await expect(universe(page, 'aa:bb:cc:00:00:06', 1)).toContainText('Universe 5');
  await expect(universe(page, 'aa:bb:cc:00:00:06', 1)).toContainText('Beacon sends nothing');
  const attention = page.getByRole('region', { name: /Needs attention/ });
  await expect(attention).toContainText(
    'Port 1 is set to universe 5 on the device; Beacon sends universe 3 to it',
  );
  await expect(attention).toContainText('Balcony');
  await shots(page, 'panel');
  // The device cards below the flags, with the mismatched port marked.
  await page.getByTestId('artnet-device-aa:bb:cc:00:00:06').scrollIntoViewIfNeeded();
  await page.getByTestId('artnet-panel').evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await shots(page, 'devices');
  await page.getByTestId('artnet-panel').evaluate((el) => {
    el.scrollTop = 0;
  });

  // Details of one device.
  await page
    .getByTestId('artnet-device-aa:bb:cc:00:00:06')
    .getByRole('button', { name: 'Details of FOH Box' })
    .click();
  await expect(page.getByText('aa:bb:cc:00:00:06').first()).toBeVisible();
  await expect(page.getByRole('definition').filter({ hasText: 'ETC' })).toBeVisible();
  await page
    .getByTestId('artnet-device-aa:bb:cc:00:00:06')
    .getByRole('button', { name: 'Details of FOH Box' })
    .click();

  // The one-click fix that programs the node asks first.
  await attention.getByRole('button', { name: 'Set port 1 to universe 3' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('This changes the device');
  await shots(page, 'confirm');
  expect(nodes.mismatched.addressed).toHaveLength(0);
  await dialog.getByRole('button', { name: 'Change the device' }).click();
  await expect(page.getByText('Port 1 of FOH Box is set to universe 3.')).toBeVisible();
  expect(nodes.mismatched.addressed).toHaveLength(1);
  expect(nodes.mismatched.outputAddress(0)).toBe(2);
  // The panel follows: the port listens to universe 3 and the mismatch is gone.
  await expect(universe(page, 'aa:bb:cc:00:00:06', 1)).toContainText(
    'Beacon universe 3 (unicast)',
    {
      timeout: 15_000,
    },
  );
  await expect(attention).not.toContainText('Port 1 is set to universe 5');
  await shots(page, 'fixed');

  // A device that is gone for good is forgotten.
  await page
    .getByTestId('artnet-device-aa:bb:cc:00:00:07')
    .getByRole('button', { name: 'Forget' })
    .click();
  await expect(page.getByTestId('artnet-device-aa:bb:cc:00:00:07')).toHaveCount(0);
});

test('Setup > Art-Net Devices opens the panel on the Patch page', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '/#/custom');
  await pickMenuItem(page, 'Setup', 'Art-Net Devices');
  await expect(page).toHaveURL(/#\/patch/);
  await expect(page.getByTestId('artnet-panel')).toBeVisible();
  await expect(page.getByTestId('artnet-device-aa:bb:cc:00:00:05')).toBeVisible({
    timeout: 15_000,
  });
});

test('Setup > Outputs links to the panel, and an operator is not offered it', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '/#/custom');
  await pickMenuItem(page, 'Setup', 'Output Settings');
  await page.getByTestId('open-artnet-devices').click();
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeHidden();
  await expect(page).toHaveURL(/#\/patch/);
  await expect(page.getByTestId('artnet-panel')).toBeVisible();

  const operator = await page.context().browser()?.newContext({ baseURL: BASE });
  const sarah = await operator?.newPage();
  if (!sarah) throw new Error('no second browser context');
  await signIn(sarah, 'Sarah', '2468', '/#/patch');
  await expect(dockTab(sarah, 'Art-Net Devices')).toHaveCount(0);
  // Nothing in the Setup menu is hers, so the menu is not offered at all.
  await expect(
    sarah.getByRole('menubar').getByRole('menuitem', { name: 'Setup', exact: true }),
  ).toHaveCount(0);
  await operator?.close();
});
