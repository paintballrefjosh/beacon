import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RealEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { seedService } from './m4-seed.js';

/**
 * Pause on the Service panel (SPEC §10.2, §5.3): off until something moves, reads Resume while
 * paused, P is the same button, and GO stays by far the biggest target on a 1024 x 768 tablet and
 * a narrow screen. Own server with the real engine (fades take time) on E2E_PORT + 36.
 * Screenshots (`service-pause-*`, dark and light) when E2E_SHOTS is set.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 36;
const BASE = `http://127.0.0.1:${PORT}`;

const listsSchema = z.array(
  z.object({ id: z.string(), name: z.string(), cues: z.array(z.object({ id: z.string() })) }),
);
const pausedSchema = z.object({
  cuelists: z.array(z.object({ cuelistId: z.string(), paused: z.boolean() })),
});

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-servicepause-'));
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
  await server.services.auth.createUser({
    name: 'Sarah',
    role: 'operator',
    credential: { kind: 'pin', secret: '2468' },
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

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('Pause on the Service panel pauses and resumes, on a tablet and a narrow screen', async ({
  page,
}) => {
  const { client } = await seedService(BASE);
  const lists = await client.request('GET', '/cuelists', {
    query: { include: 'cues' },
    schema: listsSchema,
  });
  const service = lists.find((list) => list.name === 'Sunday Morning');
  const first = service?.cues[0];
  if (!service || !first) throw new Error('no service cuelist');
  // A fade long enough to pause in.
  await client.rawCommand('cue.update', { cueId: first.id, timing: { fadeSec: 60 } });

  await page.setViewportSize({ width: 1024, height: 768 });
  await signIn(page, 'Sarah', '2468');
  await expect(page.getByRole('heading', { name: /Sunday Morning/ })).toBeVisible();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const go = button('GO');
  await expect(go).toBeEnabled();
  await expect(button('Pause')).toBeDisabled();
  await go.click();
  await expect(button('Pause')).toBeEnabled();
  await button('Pause').click();
  await expect(button('Resume')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Paused', { exact: true })).toBeVisible();
  const paused = async () =>
    (await client.request('GET', '/playback', { schema: pausedSchema })).cuelists.find(
      (list) => list.cuelistId === service.id,
    )?.paused;
  expect(await paused()).toBe(true);

  const fits = async () => {
    // The dock takes a new window size a frame or two after the resize.
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
    const boxes = await Promise.all(
      [go, button('Back'), button('Resume')].map((b) => b.boundingBox()),
    );
    const [g, back, pause] = boxes.map((b) => b ?? { x: 0, y: 0, width: 0, height: 0 });
    if (!g || !back || !pause) throw new Error('no boxes');
    for (const small of [back, pause]) {
      expect(small.height).toBeGreaterThanOrEqual(56);
      expect(small.width).toBeGreaterThanOrEqual(56);
      expect(g.width * g.height).toBeGreaterThan(3 * small.width * small.height);
    }
    // All three are on screen without scrolling.
    const height = page.viewportSize()?.height ?? 0;
    for (const b of [g, back, pause]) expect(b.y + b.height).toBeLessThanOrEqual(height);
  };
  const shots = async (name: string) => {
    for (const theme of ['dark', 'light']) {
      await page.evaluate((value) => {
        document.documentElement.dataset['theme'] = value;
      }, theme);
      if (SHOTS) mkdirSync(SHOTS, { recursive: true });
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/service-pause-${name}-${theme}.png` });
    }
  };
  await fits();
  await shots('1024');
  await page.setViewportSize({ width: 420, height: 860 });
  await fits();
  await shots('narrow');
  await page.setViewportSize({ width: 360, height: 780 });
  await fits();
  await page.setViewportSize({ width: 1024, height: 768 });

  // P is the same button.
  await page.getByRole('heading', { name: /Sunday Morning/ }).click();
  await page.keyboard.press('p');
  await expect(button('Pause')).toHaveAttribute('aria-pressed', 'false');
  expect(await paused()).toBe(false);
  await client.rawCommand('cuelist.releaseAll', {});
});
