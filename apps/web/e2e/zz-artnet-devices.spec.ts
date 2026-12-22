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
 * Art-Net Devices (SPEC 8.1.1): a fake Art-Net network with three nodes behind the server's
 * Art-Net socket, so no real packet leaves the machine. Beacon finds the nodes but sends them
 * nothing until an Admin maps them; once mapped, each node port gets the universe it listens to.
 * The window opens from the Setup menu, Output Settings and the status bar. An Admin overrides the
 * universe of one port (both values are shown, and the node is not changed) and clears it again. Screenshots (dark and light, 1366x768) when
 * E2E_SHOTS is set.
 *
 * Own server (FakeEngine) on E2E_PORT + 14.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 14;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;
let nodes: { stage: FakeArtnetNode; foh: FakeArtnetNode; leaving: FakeArtnetNode };
const engine = new FakeEngine();

test.beforeAll(async () => {
  const fake = new FakeArtnetNetwork('10.0.0.2');
  nodes = {
    stage: await fake.addNode({
      address: '10.0.0.5',
      mac: 'aa:bb:cc:00:00:05',
      shortName: 'Stage Box',
      longName: 'Stage left DMX box',
      estaManufacturer: 0x454e,
      outputs: [0, 1],
    }),
    foh: await fake.addNode({
      address: '10.0.0.6',
      mac: 'aa:bb:cc:00:00:06',
      shortName: 'FOH Box',
      longName: 'Front of house node',
      estaManufacturer: 0x6574,
      outputs: [4, 5],
    }),
    leaving: await fake.addNode({
      address: '10.0.0.7',
      mac: 'aa:bb:cc:00:00:07',
      shortName: 'Balcony',
      outputs: [8],
    }),
  };
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-artnet-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine,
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
    await page.screenshot({ path: `${SHOTS}/artnet-override-${name}-${value}.png` });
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

/** Where the engine was told to send Art-Net, all transports together. */
function engineRoutes() {
  const plans = Object.values(engine.artnetRoutes);
  return {
    destinations: Object.assign({}, ...plans.map((plan) => plan.destinations)) as Record<
      number,
      { addresses: string[] }
    >,
    remaps: plans.flatMap((plan) => plan.remaps),
  };
}

test('sends only to mapped nodes, and overrides the universe of one port', async ({ page }) => {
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
  // Universes 1, 2 and 5 are plain Art-Net outputs: Beacon sends them to the mapped nodes.
  // Universe 9 goes to the Balcony node by unicast, as set up by hand.
  const automatic = [{ protocol: 'artnet' as const }];
  await admin.putOutputs({
    frameRateHz: 44,
    universes: [
      { universe: 1, enabled: true, outputs: automatic },
      { universe: 2, enabled: true, outputs: automatic },
      { universe: 5, enabled: true, outputs: automatic },
      {
        universe: 9,
        enabled: true,
        outputs: [{ protocol: 'artnet', mode: 'unicast', unicastAddresses: ['10.0.0.7'] }],
      },
    ],
  } as never);

  await signIn(page, 'Admin', '1234', '/#/patch');
  await pickMenuItem(page, 'Setup', 'Art-Net Devices');
  const win = page.getByRole('dialog', { name: 'Art-Net devices' });
  await expect(win.getByTestId('artnet-panel')).toBeVisible();

  // All three nodes answer; then the Balcony node is switched off and goes offline.
  await expect(win.getByTestId('artnet-device-aa:bb:cc:00:00:05')).toBeVisible({
    timeout: 15_000,
  });
  await expect(win.getByTestId('artnet-device-aa:bb:cc:00:00:06')).toBeVisible();
  await expect(win.getByTestId('artnet-device-aa:bb:cc:00:00:07')).toBeVisible();
  nodes.leaving.online = false;
  await expect(
    win.getByTestId('artnet-device-aa:bb:cc:00:00:07').getByRole('img', { name: 'Offline' }),
  ).toBeVisible({ timeout: 15_000 });

  // Every card starts collapsed: just the name, address and state.
  await expect(win.getByTestId('artnet-port-aa:bb:cc:00:00:05-1-output')).toHaveCount(0);
  for (const name of ['Stage Box', 'FOH Box', 'Balcony']) {
    await win.getByRole('button', { name: `Details of ${name}` }).click();
  }

  // Found, but not mapped: nothing is sent to them, and nothing is broadcast.
  await expect(win.getByTestId('artnet-unmapped')).toContainText('Not mapped (3)');
  await expect(universe(page, 'aa:bb:cc:00:00:05', 1)).toContainText('Beacon sends nothing');
  expect(engineRoutes().destinations[1]?.addresses).toEqual([]);
  await shots(page, 'unmapped');

  // An Admin maps the two nodes the show uses.
  for (const name of ['Stage Box', 'FOH Box']) {
    await win.getByRole('button', { name: `Map ${name}` }).click();
    await expect(page.getByText(`Mapped ${name}.`)).toBeVisible();
  }
  await expect(win.getByTestId('artnet-mapped')).toContainText('Mapped nodes (2)');
  await expect(win.getByTestId('artnet-unmapped')).toContainText('Not mapped (1)');

  // Mapped nodes get the universes their ports listen to.
  await expect(universe(page, 'aa:bb:cc:00:00:05', 1)).toContainText(
    'Beacon universe 1 (automatic)',
  );
  await expect(universe(page, 'aa:bb:cc:00:00:05', 2)).toContainText(
    'Beacon universe 2 (automatic)',
  );
  await expect(universe(page, 'aa:bb:cc:00:00:06', 1)).toContainText(
    'Beacon universe 5 (automatic)',
  );
  await expect.poll(() => engineRoutes().destinations[1]?.addresses).toEqual(['10.0.0.5']);
  // Beacon has no universe 6, which the second FOH port listens to.
  await expect(universe(page, 'aa:bb:cc:00:00:06', 2)).toContainText('Beacon sends nothing');
  const attention = page.getByRole('region', { name: /Needs attention/ });
  await expect(attention).toContainText('FOH Box port 2 listens to universe 6');
  await expect(attention).toContainText('Balcony (10.0.0.7) is offline');
  // The status bar counts the mapped nodes, and flags the one that is not mapped.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('artnet-nodes-online')).toHaveText('2 of 2 Art-Net nodes online');
  // Only a node that answers is flagged as not mapped: the Balcony one is switched off.
  await expect(page.getByTestId('artnet-nodes-unmapped')).toHaveCount(0);
  nodes.leaving.online = true;
  await expect(page.getByTestId('artnet-nodes-unmapped')).toHaveText('1 node not mapped', {
    timeout: 15_000,
  });
  await shots(page, 'footer');
  await page.getByTestId('artnet-nodes-online').click();
  await expect(win).toBeVisible();
  nodes.leaving.online = false;
  await expect(
    win.getByTestId('artnet-device-aa:bb:cc:00:00:07').getByRole('img', { name: 'Offline' }),
  ).toBeVisible({ timeout: 15_000 });
  // The window opens collapsed again.
  for (const name of ['Stage Box', 'FOH Box', 'Balcony']) {
    await win.getByRole('button', { name: `Details of ${name}` }).click();
  }

  // Override the first FOH port: universe 17, which first needs an Art-Net output.
  const first = universe(page, 'aa:bb:cc:00:00:06', 1);
  await first.getByRole('button', { name: 'Override the universe of port 1 of FOH Box' }).click();
  const dialog = page.getByRole('dialog').last();
  await dialog.getByLabel('Universe to send').fill('17');
  await expect(
    dialog.getByRole('checkbox', { name: 'Also add an Art-Net output for universe 17' }),
  ).toBeChecked();
  await shots(page, 'dialog');
  await dialog.getByTestId('artnet-override-submit').click();
  await expect(page.getByText('Port 1 of FOH Box now gets universe 17.')).toBeVisible();

  await expect(first.getByTestId('artnet-port-universe')).toHaveText(
    'Override: universe 17 · Node: universe 5',
  );
  await expect(first.getByText('Overridden')).toBeVisible();
  await expect(first).toContainText('Beacon universe 17 (override)');
  await expect
    .poll(() => engineRoutes().remaps)
    .toEqual([{ universe: 17, portAddress: 4, addresses: ['10.0.0.6'] }]);
  // The node itself still listens to what it did.
  expect(nodes.foh.outputAddress(0)).toBe(4);
  // The override is stored under the node's MAC address.
  expect((await admin.artnetDevices()).overrides).toMatchObject([
    { id: 'aa:bb:cc:00:00:06/1/0', universe: 17, present: true },
  ]);
  await first.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await shots(page, 'panel');

  await first.getByRole('button', { name: 'Clear the override of port 1 of FOH Box' }).click();
  await expect(first.getByTestId('artnet-port-universe')).toHaveText('Universe 5');
  await expect(first).toContainText('Beacon universe 5 (automatic)');
  await expect.poll(() => engineRoutes().remaps).toEqual([]);

  // Details of one device.
  await expect(page.getByRole('definition').filter({ hasText: 'ETC' })).toBeVisible();

  // A device that is gone for good is forgotten.
  await win
    .getByTestId('artnet-device-aa:bb:cc:00:00:07')
    .getByRole('button', { name: 'Forget' })
    .first()
    .click();
  await expect(win.getByTestId('artnet-device-aa:bb:cc:00:00:07')).toHaveCount(0);
  // It turns up again, not mapped.
  nodes.leaving.online = true;
  await expect(win.getByTestId('artnet-unmapped')).toContainText('Balcony', { timeout: 15_000 });
});

test('Setup > Art-Net Devices opens a window over the page', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '/#/custom');
  await pickMenuItem(page, 'Setup', 'Art-Net Devices');
  const win = page.getByRole('dialog', { name: 'Art-Net devices' });
  await expect(win.getByTestId('artnet-panel')).toBeVisible();
  // The page behind it did not change.
  await expect(page).toHaveURL(/#\/custom/);
  await expect(win.getByTestId('artnet-device-aa:bb:cc:00:00:05')).toBeVisible({
    timeout: 15_000,
  });
});

test('the status bar flag opens the window at the nodes that are not mapped', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '/#/custom');
  await page.getByTestId('artnet-nodes-unmapped').click();
  const win = page.getByRole('dialog', { name: 'Art-Net devices' });
  await expect(win.getByTestId('artnet-unmapped')).toBeVisible({ timeout: 15_000 });
  await expect(win.getByRole('button', { name: 'Map Balcony' })).toBeFocused();
});

test('Setup > Outputs links to the window, and an operator is not offered it', async ({ page }) => {
  await signIn(page, 'Admin', '1234', '/#/custom');
  await pickMenuItem(page, 'Setup', 'Output Settings');
  await page.getByTestId('open-artnet-devices').click();
  await expect(page.getByRole('dialog', { name: 'Settings', exact: true })).toBeHidden();
  await expect(
    page.getByRole('dialog', { name: 'Art-Net devices' }).getByTestId('artnet-panel'),
  ).toBeVisible();

  const operator = await page.context().browser()?.newContext({ baseURL: BASE });
  const sarah = await operator?.newPage();
  if (!sarah) throw new Error('no second browser context');
  await signIn(sarah, 'Sarah', '2468', '/#/patch');
  await expect(dockTab(sarah, 'Art-Net Devices')).toHaveCount(0);
  // Nothing in the Setup menu is hers, so the menu is not offered at all.
  await expect(
    sarah.getByRole('menubar').getByRole('menuitem', { name: 'Setup', exact: true }),
  ).toHaveCount(0);
  // She sees the count, as a plain readout.
  await expect(sarah.getByTestId('artnet-nodes-online')).toBeVisible();
  await expect(sarah.locator('button[data-testid="artnet-nodes-online"]')).toHaveCount(0);
  await operator?.close();
});

test('names a node in Beacon, and an alert in the status bar names it when it drops offline', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await signIn(page, 'Admin', '1234', '/#/custom');
  await pickMenuItem(page, 'Setup', 'Art-Net Devices');
  const win = page.getByRole('dialog', { name: 'Art-Net devices' });
  const card = win.getByTestId('artnet-device-aa:bb:cc:00:00:06');
  await expect(card).toBeVisible({ timeout: 15_000 });
  // Collapsed again after a reload: open it and give the node a name (its own cannot be set).
  await card.getByRole('button', { name: 'Details of FOH Box' }).click();
  await card.getByTestId('artnet-alias-input').fill('Front house');
  await card.getByTestId('artnet-alias-save').click();
  await expect(card.getByRole('heading', { name: 'Front house' })).toBeVisible();
  await expect(card).toContainText('Name on the node');
  await win.getByTestId('artnet-close').click();

  nodes.foh.online = false;
  const alert = page.getByTestId('artnet-offline-alert');
  await expect(alert).toContainText('Front house went offline', { timeout: 15_000 });
  await shots(page, 'offline-alert');
  // It stays, also when the node answers again, until the X is clicked.
  nodes.foh.online = true;
  await page.waitForTimeout(1500);
  await expect(alert).toBeVisible();
  await page.getByTestId('artnet-offline-alert-close').click();
  await expect(alert).toHaveCount(0);

  // Clicking the alert opens the devices window.
  nodes.foh.online = false;
  await expect(alert).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('artnet-offline-alert-open').click();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Art-Net devices' })).toBeVisible();
  nodes.foh.online = true;
});
