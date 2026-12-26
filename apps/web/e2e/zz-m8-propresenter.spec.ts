import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BeaconClient } from '@beacon/client';
import { FakeEngine, createServer } from '@beacon/server';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { z } from 'zod';
import { closeSettings, openSettings } from './menu.js';
import { MockProPresenter } from './mock-propresenter.js';

/**
 * M8 exit criterion (SPEC §16), ProPresenter part: "ProPresenter fires cues".
 *
 * A mock ProPresenter (HTTP, on 127.0.0.1, with the streaming `POST /v1/status/updates`) runs in
 * this process and the spec boots its own Beacon server (FakeEngine, a show with a five-cue
 * cuelist). In the browser: add the ProPresenter connection in the Integrations panel and see it
 * connect; in the triggers panel create a "Follow slides -> cues" rule for "Amazing Grace" by
 * picking the current presentation; then move the mock's slides 0 -> 1 -> 2 and watch the
 * Service panel's current cue follow (cue 1, 2, 3) and the rule's "last fired" update. A slide
 * of another presentation fires nothing.
 */

const SHOTS = process.env['E2E_SHOTS'];
const PORT = Number(process.env['E2E_PORT'] ?? 18080) + 2;
const BASE = `http://127.0.0.1:${PORT}`;

const AMAZING = '0a0a0a0a-0000-4000-8000-000000000001';
const HOW_GREAT = '0a0a0a0a-0000-4000-8000-000000000002';

const mock = new MockProPresenter()
  .add({
    uuid: AMAZING,
    name: 'Amazing Grace',
    groups: [
      {
        name: 'Verse 1',
        slides: [
          { label: 'V1a', text: 'Amazing grace how sweet the sound' },
          { label: 'V1b', text: 'That saved a wretch like me' },
          { label: 'V1c', text: 'I once was lost but now am found' },
        ],
      },
      {
        name: 'Chorus',
        slides: [
          { label: 'C1', text: 'My chains are gone' },
          { label: 'C2', text: 'I have been set free' },
        ],
      },
    ],
  })
  .add({
    uuid: HOW_GREAT,
    name: 'How Great Is Our God',
    groups: [
      {
        name: 'Verse',
        slides: [
          { label: 'V1', text: 'The splendor of the King' },
          { label: 'V2', text: 'How great is our God' },
        ],
      },
    ],
  });

let stopServer: (() => Promise<void>) | undefined;

test.beforeAll(async () => {
  await mock.listen();
  // The song is already on screen when Beacon connects.
  mock.select(AMAZING, 0);

  const dataDir = mkdtempSync(join(tmpdir(), 'beacon-e2e-pp-'));
  const server = createServer({
    dataDir,
    host: '127.0.0.1',
    port: PORT,
    logLevel: 'warn',
    engine: new FakeEngine(),
    propresenter: {
      timing: {
        pollIntervalMs: 50,
        backoffInitialMs: 100,
        backoffMaxMs: 400,
        requestTimeoutMs: 2000,
      },
    },
  });
  await server.app.ready();
  await server.services.auth.bootstrapAdmin({
    name: 'Admin',
    credential: { kind: 'pin', secret: '1234' },
  });
  await server.listen();
  stopServer = async () => {
    await server.close();
    await mock.close();
    rmSync(dataDir, { recursive: true, force: true });
  };

  // A show with a five-cue cuelist.
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  const venue = (await client.rawCommand('venue.create', { name: 'Chapel' })) as { id: string };
  const show = (await client.rawCommand('show.create', {
    name: 'Sunday Worship',
    venueId: venue.id,
  })) as { id: string };
  await client.rawCommand('show.open', { showId: show.id });
  const list = (await client.rawCommand('cuelist.create', { name: 'Worship' })) as { id: string };
  for (let n = 1; n <= 5; n++) {
    await client.rawCommand('cue.create', {
      cuelistId: list.id,
      number: String(n),
      name: `Cue ${n}`,
    });
  }
});

test.afterAll(async () => {
  await stopServer?.();
});

test.use({ baseURL: BASE });

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m8w-pp-${name}.png` });
}

async function addPanel(page: Page, name: RegExp): Promise<void> {
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name }).click();
}

async function closeAllPanels(page: Page): Promise<void> {
  const close = page.getByRole('button', { name: 'Close panel' });
  for (let i = 0; i < 20 && (await close.count()) > 0; i++) await close.first().click();
}

const playbackSchema = z.object({
  cuelists: z.array(z.object({ name: z.string(), activeCueNumber: z.string().nullable() })),
});

test('ProPresenter slides fire cues through a follow-the-slides rule', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = new BeaconClient({ baseUrl: BASE });
  await admin.login({ name: 'Admin', pin: '1234' });
  const activeCue = async (): Promise<string | null> => {
    const state = await admin.request('GET', '/playback', { schema: playbackSchema });
    return state.cuelists.find((list) => list.name === 'Worship')?.activeCueNumber ?? null;
  };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill('Admin');
  for (const digit of '1234') await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await closeAllPanels(page);

  // ---- connect --------------------------------------------------------------------------------
  const win = await openSettings(page, 'Setup', /^Integrations/);
  await page.getByRole('tab', { name: 'ProPresenter' }).click();
  await expect(page.getByRole('tab', { name: 'ProPresenter' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('button', { name: 'Add connection' }).first().click();
  // The Settings window stays open under the dialogs a section opens: the newest dialog is last.
  const connectDialog = page.getByRole('dialog').last();
  await connectDialog.getByLabel('Name').fill('Sanctuary');
  await connectDialog.getByLabel('Host').fill('127.0.0.1');
  await connectDialog.getByLabel('Port').fill(String(mock.port));
  await shot(page, 'connection-form');
  await connectDialog.getByRole('button', { name: 'Add connection' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);

  const connection = page.getByTestId('pp-connection-Sanctuary');
  await expect(connection.getByTestId('pp-state')).toHaveText('Connected', { timeout: 15_000 });
  await expect(connection.getByTestId('pp-mode')).toHaveText('Live updates');
  await expect(connection.getByTestId('pp-now')).toHaveText('Amazing Grace · slide 1');
  await shot(page, 'connected');

  // ---- the rule --------------------------------------------------------------------------------
  await win.getByRole('button', { name: 'ProPresenter triggers' }).click();
  await expect(page.getByTestId('monitor-now-Sanctuary')).toHaveText('Amazing Grace · slide 1');
  await page.getByRole('button', { name: 'Add rule' }).first().click();
  const editor = page.getByRole('dialog').last();
  await editor
    .getByRole('button', { name: /^Use the current presentation: Amazing Grace/ })
    .click();
  // The show's only cuelist is picked for a new rule.
  await expect(
    editor.getByLabel('Cuelist', { exact: true }).locator('option:checked'),
  ).toContainText('Worship');
  await expect(editor.getByLabel('Offset')).toHaveValue('1');
  await expect(editor.getByTestId('offset-preview')).toContainText(
    'slide 1 → cue 1, slide 2 → cue 2, slide 3 → cue 3',
  );
  await editor.getByRole('button', { name: 'Pick from the current slides' }).click();
  await expect(editor.getByTestId('slide-picker').getByTestId('slide-4')).toContainText(
    'My chains are gone',
  );
  await shot(page, 'rule-editor');
  await editor.getByRole('button', { name: 'Hide the slide list' }).click();
  await editor.getByRole('button', { name: 'Add rule' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(1);

  const summary = page.locator('[data-testid^="summary-"]').first();
  await expect(summary).toContainText(
    'When Amazing Grace goes to any slide → follow the slides in Worship',
  );
  const fired = page.locator('[data-testid^="fired-"]').first();
  await expect(fired).toHaveAttribute('data-state', 'none');
  await shot(page, 'rule-list');

  // ---- slides fire cues ------------------------------------------------------------------------
  await closeSettings(page);
  await addPanel(page, /^Service/);
  const current = page.locator('[data-role="current"]');
  expect(await activeCue()).toBeNull();

  // Another song goes on screen first: it matches no rule, so nothing happens.
  await mock.setSlide(HOW_GREAT, 0, { announcePresentation: true });
  await page.waitForTimeout(600);
  expect(await activeCue()).toBeNull();

  // Back to Amazing Grace's first slide: slide 1 -> cue 1, then 2 and 3.
  for (const [index, cue] of [
    [0, '1'],
    [1, '2'],
    [2, '3'],
  ] as const) {
    await mock.setSlide(AMAZING, index, { announcePresentation: index === 0 });
    await expect.poll(activeCue, { timeout: 10_000 }).toBe(cue);
    await expect(current).toContainText(`Cue ${cue}`);
  }
  await shot(page, 'service-follows');

  // A slide of another presentation fires nothing (the Service panel stays on cue 3).
  await mock.setSlide(HOW_GREAT, 1, { announcePresentation: true });
  await page.waitForTimeout(600);
  expect(await activeCue()).toBe('3');
  await expect(current).toContainText('Cue 3');

  // The rule shows when it last fired.
  await openSettings(page, 'Setup', /^ProPresenter triggers/);
  await expect(fired).toHaveAttribute('data-state', 'ok');
  await expect(fired).toContainText('Fired');
  // The monitor follows the other song too.
  await expect(page.getByTestId('monitor-now-Sanctuary')).toHaveText(
    'How Great Is Our God · slide 2',
  );
  await shot(page, 'fired');

  // ---- the machine goes away and comes back ------------------------------------------------------
  await closeSettings(page);
  const { port } = mock;
  await mock.close();
  await expect(page.getByText(/^Lost the connection to Sanctuary/)).toBeVisible();
  await shot(page, 'lost');
  await mock.listen(port);
  await expect(page.getByText('Sanctuary is connected again.')).toBeVisible();
});
