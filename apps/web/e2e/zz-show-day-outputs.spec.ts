import { createSocket } from 'node:dgram';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { outputConfigSchema } from '@beacon/core';
import { FakeArtnetNetwork, RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dockTab } from './dock.js';
import { sectionTitle, setTheme, settingsWindow } from './menu.js';

/**
 * Show day, output status always visible: the status bar shows a small indicator for each
 * configured output (here Art-Net and sACN, sent by the real engine over loopback to receivers in
 * this process). It says "sending" with the frame rate, and clicking it opens the Output settings
 * for an Admin, or the Output Monitor for a user who cannot configure outputs. Screenshots of the
 * status bar in the dark, dim and light themes when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 17;
const BASE = `http://127.0.0.1:${PORT}`;

let stopServer: (() => Promise<void>) | undefined;
let sacnPort = 0;
let artnetPort = 0;

test.beforeAll(async () => {
  // Two UDP sockets stand in for the lighting nodes: the outputs send to them over loopback.
  const listen = async () => {
    const socket = createSocket('udp4');
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    return socket;
  };
  const sacn = await listen();
  const artnet = await listen();
  sacnPort = sacn.address().port;
  artnetPort = artnet.address().port;

  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-showday-out-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new RealEngine(),
    // Art-Net discovery polls while an Art-Net output exists: never on the real network.
    hardware: { artnetSocket: new FakeArtnetNetwork('10.255.0.1').createSocket },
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
    sacn.close();
    artnet.close();
    rmSync(dataDir, { recursive: true, force: true });
  };
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE });

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/showday-${name}.png` });
  // The status bar on its own, large enough to read.
  await page.getByRole('contentinfo').screenshot({ path: `${SHOTS}/showday-${name}-bar.png` });
}

test('the status bar shows each configured output sending, and opens its settings', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  await admin.putOutputs(
    outputConfigSchema.parse({
      universes: [
        {
          universe: 1,
          outputs: [
            { protocol: 'sacn', mode: 'unicast', unicastAddresses: ['127.0.0.1'], port: sacnPort },
            {
              protocol: 'artnet',
              mode: 'unicast',
              unicastAddresses: ['127.0.0.1'],
              port: artnetPort,
            },
          ],
        },
      ],
    }),
  );

  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page, 'Admin', '1234');
  const artnet = page.getByTestId('output-artnet');
  const sacn = page.getByTestId('output-sacn');
  await expect(artnet).toHaveAttribute('data-state', 'sending', { timeout: 20_000 });
  await expect(sacn).toHaveAttribute('data-state', 'sending', { timeout: 20_000 });
  await expect(artnet).toContainText('Art-Net');
  await expect(artnet).toContainText(/\d+ fps/);
  await expect(sacn).toContainText(/\d+ fps/);
  // Nothing else is configured, so nothing else is listed.
  await expect(page.getByTestId('output-usb')).toHaveCount(0);
  // The frame rate is the engine's (44 Hz), within a report or two.
  const fps = Number((await artnet.innerText()).match(/(\d+) fps/)?.[1]);
  expect(fps).toBeGreaterThanOrEqual(30);
  expect(fps).toBeLessThanOrEqual(46);

  await shot(page, 'status-dark');
  await setTheme(page, 'Dim');
  await shot(page, 'status-dim');
  await setTheme(page, 'Light');
  await shot(page, 'status-light');
  await setTheme(page, 'Dark');

  // An Admin: the indicator opens Setup > Output Settings.
  await artnet.click();
  await expect(settingsWindow(page)).toBeVisible();
  await expect(sectionTitle(page)).toHaveText('Output Settings');
  await page.keyboard.press('Escape');
  await expect(settingsWindow(page)).toHaveCount(0);
});

test('a user who cannot configure outputs gets the Output Monitor', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await signIn(page, 'Sarah', '2468');
  const sacn = page.getByTestId('output-sacn');
  await expect(sacn).toHaveAttribute('data-state', 'sending', { timeout: 20_000 });
  await expect(sacn).toHaveAttribute('title', /output monitor/i);
  await sacn.click();
  await expect(dockTab(page, 'Output Monitor')).toBeVisible();
});
