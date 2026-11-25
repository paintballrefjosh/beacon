import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { dockTab } from './dock.js';
import { BASE, dmx, seedService } from './m4-seed.js';
import { McpClient } from './m5-mcp.js';

/**
 * The AI review UI in a real browser against the real server. The AI is a Programmer-role API
 * token speaking MCP (`create_look` + `record_cue` through `POST /mcp`), so every pending review,
 * toast and `show.changes` event is the server's own. The person at the console then works
 * through the review: toast, badges, Cue Sheet, Cue Editor, AI Review, Preview, approve, reject.
 * (The whole M5 exit, down to the DMX output, is `zz-m5-review.spec.ts`.)
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m5-real-ui-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** A GET of the REST API as the signed-in client (its session cookie), parsed but not validated. */
async function getJson<T>(client: BeaconClient, path: string): Promise<T> {
  const cookie = client.cookieHeader;
  const response = await fetch(`${BASE}/api/v1${path}`, cookie ? { headers: { cookie } } : {});
  if (!response.ok) throw new Error(`GET ${path} failed: HTTP ${response.status}`);
  return (await response.json()) as T;
}

interface CueApi {
  id: string;
  number: string;
  name: string;
  review?: { status: string; previous: unknown };
  values: Record<string, Record<string, { value?: number }>>;
}

test('AI review: toast, badges, review panel, preview, approve and reject', async ({ page }) => {
  test.setTimeout(180_000);
  const { client, cuelistId, fixtureIds } = await seedService();
  for (const mine of await client.listLayouts()) {
    if (mine.scope === 'user') await client.deleteLayout(mine.id);
  }
  const cues = async () =>
    (await getJson<{ cues: CueApi[] }>(client, `/cuelists/${cuelistId}`)).cues;
  const cueByNumber = async (number: string) => (await cues()).find((c) => c.number === number);

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'Admin', '1234');
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();
  // Nothing is waiting yet: no top bar button.
  await expect(page.getByRole('button', { name: /AI: \d+ to review/ })).toHaveCount(0);

  // The AI: a token with the Programmer role and MCP.
  const created = (await client.rawCommand('token.create', {
    name: 'AI assistant',
    role: 'programmer',
  })) as { secret: string };
  const mcp = new McpClient(created.secret);
  await mcp.initialize();
  const silence = await dmx(client);

  // It changes an existing cue (2, "Worship", 100 %) ...
  await mcp.recordDimmers(cuelistId, '2', 'Worship (AI)', 30);
  // ... a toast offers the review.
  const toast = page.getByRole('status').filter({ hasText: 'AI assistant changed Cue 2' });
  await expect(toast).toContainText('review');
  await shot(page, 'toast');
  await toast.getByRole('button', { name: 'Review' }).click();
  await expect(page.getByRole('list', { name: 'AI changes waiting for review' })).toBeVisible();

  // ... and records four new cues.
  await mcp.recordDimmers(cuelistId, '4', 'Quiet blue', 70);
  await mcp.recordDimmers(cuelistId, '5', 'Spare one', 40);
  await mcp.recordDimmers(cuelistId, '6', 'Spare two', 50);
  await mcp.recordDimmers(cuelistId, '7', 'Spare three', 60);
  expect((await cues()).filter((c) => c.review?.status === 'pending')).toHaveLength(5);
  expect(await dmx(client)).toEqual(silence);

  // The top bar button and the tab badge count the pending cues.
  await expect(page.getByRole('button', { name: 'AI: 5 to review' })).toBeVisible();
  await expect(page.getByTestId('ai-review-tab-badge')).toContainText('5');

  // AI Review: the list, the diff of a changed cue and of a new one.
  const list = page.getByRole('list', { name: 'AI changes waiting for review' });
  await expect(list.getByRole('button')).toHaveCount(5);
  await list.getByRole('button').filter({ hasText: 'Worship (AI)' }).click();
  const diff = page.getByTestId('review-diff');
  await expect(diff).toContainText('changed this cue');
  const dimmerRow = diff.locator('tr[data-attribute="Dimmer"]').first();
  await expect(dimmerRow.locator('[data-column="before"]')).toContainText('100%');
  await expect(dimmerRow.locator('[data-column="after"]')).toContainText('30%');
  await shot(page, 'review-changed');
  await list.getByRole('button').filter({ hasText: 'Quiet blue' }).click();
  await expect(diff).toContainText('created this cue');
  await expect(diff.locator('tr[data-attribute="Dimmer"]').first()).toContainText('70%');
  await shot(page, 'review-new');

  // Preview this change: the 2D plan opens in Preview on that cue; the output stays dark.
  await page.getByRole('button', { name: 'Preview this change' }).click();
  await expect(page.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'requested');
  await expect(page.getByTestId('plan-view-label')).toContainText('Cue 4');
  await expect(page.getByTestId('plan-view-label-show-stage')).toBeVisible();
  await expect
    .poll(async () =>
      page
        .locator('li[data-fixture-id]')
        .evaluateAll((rows) => rows.map((row) => Number(row.getAttribute('data-intensity')))),
    )
    .toEqual(fixtureIds.map(() => 0.7));
  await shot(page, 'plan-preview');
  expect(await dmx(client)).toEqual(silence);

  // The Cue Sheet marks the AI cues with a pill and has inline Approve / Reject.
  await dockTab(page, /Sunday Morning|House|Live/).click();
  for (const number of ['2', '4', '5', '6', '7']) {
    await expect(
      page.locator(`[role="row"][data-number="${number}"] [data-testid="ai-badge"]`),
    ).toBeVisible();
  }
  await expect(page.locator('[role="row"][data-number="1"] [data-testid="ai-badge"]')).toHaveCount(
    0,
  );
  await shot(page, 'cue-sheet');

  // Reject a new cue inline: it is deleted.
  await page.getByRole('button', { name: 'Reject Cue 5' }).click();
  await expect(page.locator('[role="row"][data-number="5"]')).toHaveCount(0);
  expect(await cueByNumber('5')).toBeUndefined();

  // Cue Editor: banner on a changed cue, and "Show previous".
  await page.locator('[role="row"][data-number="2"]').click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Cue Editor/ }).click();
  const banner = page.getByRole('region', { name: 'AI change waiting for review' });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole('button', { name: 'Show previous' })).toBeVisible();
  await banner.getByRole('button', { name: 'Show previous' }).click();
  await expect(banner.getByRole('button', { name: 'Show current' })).toBeVisible();
  await shot(page, 'cue-editor-previous');
  await banner.getByRole('button', { name: 'Show current' }).click();

  // Reject the changed cue in AI Review: it is back the way it was.
  await page.getByRole('tab', { name: /AI Review/ }).click();
  await list.getByRole('button').filter({ hasText: 'Worship (AI)' }).click();
  await page.getByRole('button', { name: 'Reject Cue 2' }).click();
  await expect(list.getByRole('button')).toHaveCount(3);
  const restored = await cueByNumber('2');
  expect(restored?.name).toBe('Worship');
  expect(restored?.review).toBeUndefined();
  for (const id of fixtureIds) expect(restored?.values[id]?.['Dimmer']?.value).toBe(1);

  // Approve a cue: it stays, without its review.
  await list.getByRole('button').filter({ hasText: 'Quiet blue' }).click();
  await page.getByRole('button', { name: 'Approve Cue 4' }).click();
  await expect(list.getByRole('button')).toHaveCount(2);
  const kept = await cueByNumber('4');
  expect(kept?.name).toBe('Quiet blue');
  expect(kept?.review).toBeUndefined();
  await expect(page.getByRole('button', { name: 'AI: 2 to review' })).toBeVisible();
  await shot(page, 'approved-one');

  // Approve all asks first.
  await page.getByRole('button', { name: /Approve all/ }).click();
  await shot(page, 'approve-all');
  await page.getByRole('dialog').getByRole('button', { name: 'Approve all' }).click();
  await expect(page.getByTestId('review-empty')).toBeVisible();
  await expect(page.getByRole('button', { name: /AI: \d+ to review/ })).toHaveCount(0);
  await expect(page.getByTestId('ai-review-tab-badge')).toHaveCount(0);
  expect((await cues()).filter((c) => c.review)).toHaveLength(0);
  expect((await cues()).map((c) => c.number)).toEqual(['1', '2', '3', '4', '6', '7']);
  await shot(page, 'empty');

  // The output never moved: nothing was played.
  expect(await dmx(client)).toEqual(silence);
});

test('Connect an AI assistant: token, snippets, and the MCP switch', async ({ page }) => {
  test.setTimeout(60_000);
  const client: BeaconClient = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  for (const mine of await client.listLayouts()) {
    if (mine.scope === 'user') await client.deleteLayout(mine.id);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await signIn(page, 'Admin', '1234');
  await page.getByRole('button', { name: 'Admin' }).click();
  await page.getByRole('menuitem', { name: 'Connect an AI assistant…' }).click();
  const dialog = page.getByRole('dialog', { name: 'Connect an AI assistant' });
  await expect(dialog).toContainText('MCP (Model Context Protocol)');
  await expect(dialog.getByLabel("Beacon's MCP address")).toContainText('/mcp');
  await shot(page, 'connect-ai');
  await dialog.getByRole('button', { name: 'Create token' }).click();
  const secret = await dialog.getByTestId('connect-secret').innerText();
  expect(secret.length).toBeGreaterThan(10);
  await expect(dialog.getByLabel('For AI apps that connect to a web address')).toContainText(
    `Bearer ${secret}`,
  );
  await dialog.getByLabel('For AI apps that only start local programs').scrollIntoViewIfNeeded();
  await shot(page, 'connect-ai-token');
  // Clean up the token this created.
  const tokens = await client.listTokens();
  for (const token of tokens.filter((t) => t.name === 'AI assistant')) {
    await client.rawCommand('token.revoke', { tokenId: token.id }).catch(() => undefined);
  }
});
