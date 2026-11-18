import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';
import { BASE, seedService } from './m4-seed.js';

/**
 * M5-W: the AI review UI in a real browser, against the real M4 server with the AI side
 * played by the test. The cues "recorded by an AI" are injected into the REST answers (a
 * `review` field on two cues, `GET /reviews`, the two review commands) and the `show.changes`
 * event arrives through a WebSocket route, so this runs without the MCP endpoint. The real
 * end-to-end flow is `zz-m5-review.spec.ts`.
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m5w-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/');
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

type Json = Record<string, unknown>;
const AI_AT = '2026-03-01T10:30:00.000Z';

test('AI review: toast, badges, review panel, preview and approve', async ({ page }) => {
  test.setTimeout(120_000);
  const { client, cuelistId, fixtureIds } = await seedService();
  const first = fixtureIds[0] ?? '';
  const second = fixtureIds[1] ?? '';
  for (const mine of await client.listLayouts()) {
    if (mine.scope === 'user') await client.deleteLayout(mine.id);
  }

  // What the server "knows": cue 2 was changed by the AI (it was dimmer 30 % and named
  // "Worship"), cue 3 was recorded by it.
  const pending = new Map<string, Json>();
  const by = { kind: 'token', id: 'tok-ai', displayName: 'AI assistant' };
  const fetchList = async () => await getJson<{ cues: Json[] }>(client, `/cuelists/${cuelistId}`);
  const seeded = (await fetchList()).cues;
  const cue3Id = String(seeded.find((cue) => cue['number'] === '3')?.['id']);
  // Cue 3 gets the look the AI "recorded", so the plan's Preview has something to show.
  await client.rawCommand('cue.update', {
    cueId: cue3Id,
    name: 'Quiet blue',
    values: {
      [first]: { Dimmer: { kind: 'raw', value: 0.6 } },
      [second]: { Dimmer: { kind: 'raw', value: 0.25 } },
    },
  });
  const real = await fetchList();
  const cue2 = real.cues.find((cue) => cue['number'] === '2');
  const cue3 = real.cues.find((cue) => cue['number'] === '3');
  if (!cue2 || !cue3) throw new Error('seed cues missing');
  pending.set(String(cue2['id']), {
    status: 'pending',
    by,
    at: AI_AT,
    previous: {
      ...cue2,
      name: 'Worship (old)',
      values: { [first]: { Dimmer: { kind: 'raw', value: 0.3 } } },
    },
  });
  pending.set(String(cue3['id']), { status: 'pending', by, at: AI_AT, previous: null });

  const decorate = (cue: Json): Json => {
    const review = pending.get(String(cue['id']));
    if (!review) return cue;
    return { ...cue, review };
  };
  const decorateList = (list: Json): Json => ({
    ...list,
    ...(Array.isArray(list['cues']) ? { cues: (list['cues'] as Json[]).map(decorate) } : {}),
  });

  await page.route('**/api/v1/cuelists**', async (route) => {
    const request = route.request();
    if (request.method() !== 'GET' || /\/state(\?|$)/.test(request.url())) return route.fallback();
    const response = await route.fetch();
    const body = (await response.json()) as Json | Json[];
    await route.fulfill({
      response,
      json: Array.isArray(body) ? body.map(decorateList) : decorateList(body),
    });
  });
  await page.route('**/api/v1/reviews', async (route) => {
    const items = real.cues.flatMap((cue) => {
      const live = decorate(cue);
      const review = pending.get(String(cue['id']));
      return review
        ? [
            {
              cuelistId,
              cuelistNumber: 1,
              cuelistName: 'Sunday Morning',
              cueId: cue['id'],
              cueNumber: cue['number'],
              cueName: live['name'],
              review,
            },
          ]
        : [];
    });
    await route.fulfill({ json: { items } });
  });
  await page.route('**/api/v1/commands/cue.approve', async (route) => {
    for (const id of (route.request().postDataJSON() as { cueIds: string[] }).cueIds)
      pending.delete(id);
    await route.fulfill({ json: {} });
  });
  await page.route('**/api/v1/commands/cue.reject', async (route) => {
    for (const id of (route.request().postDataJSON() as { cueIds: string[] }).cueIds)
      pending.delete(id);
    await route.fulfill({ json: {} });
  });

  // The WebSocket passes through; the test can add an event from "the server" to it.
  let socket: WebSocketRoute | null = null;
  await page.routeWebSocket(/\/api\/v1\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => ws.send(message));
    socket = ws;
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'Admin', '1234');
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();

  // The top bar button and the tab badge count the pending cues.
  await expect(page.getByRole('button', { name: 'AI: 2 to review' })).toBeVisible();
  await expect(page.getByTestId('ai-review-tab-badge')).toContainText('2');

  // A new AI change arrives: toast with a Review action.
  await expect.poll(() => socket !== null).toBe(true);
  (socket as WebSocketRoute | null)?.send(
    JSON.stringify({
      type: 'event',
      topic: 'show.changes',
      data: {
        entity: 'cue',
        op: 'create',
        ids: [String(cue3['id'])],
        parentId: cuelistId,
        patch: [{ op: 'add', path: '', value: { number: '3', name: 'Quiet blue' } }],
        actor: { kind: 'token', id: 'tok-ai', displayName: 'AI assistant', via: 'mcp' },
      },
    }),
  );
  const toast = page.getByRole('status').filter({ hasText: 'AI assistant recorded Cue 3' });
  await expect(toast).toContainText('review');
  await shot(page, 'toast');
  await toast.getByRole('button', { name: 'Review' }).click();

  // AI Review: the list, the diff of a changed cue and of a new one.
  const list = page.getByRole('list', { name: 'AI changes waiting for review' });
  await expect(list.getByRole('button')).toHaveCount(2);
  await list.getByRole('button').filter({ hasText: 'Worship' }).click();
  const diff = page.getByTestId('review-diff');
  await expect(diff).toContainText('changed this cue');
  await expect(diff.locator('tr[data-attribute="Dimmer"]').first()).toContainText('30%');
  await shot(page, 'review-changed');
  await list.getByRole('button').filter({ hasText: 'Quiet blue' }).click();
  await expect(diff).toContainText('created this cue');
  await shot(page, 'review-new');

  // Preview this change: the 2D plan opens in Preview on that cue.
  await page.getByRole('button', { name: 'Preview this change' }).click();
  await expect(page.getByTestId('plan-preview-badge')).toBeVisible();
  await expect(page.getByTestId('plan-preview-label')).toContainText('Cue 3');
  await shot(page, 'plan-preview');

  // The Cue Sheet shows the AI pill and inline Approve / Reject.
  await page.getByRole('tab', { name: 'Cue Sheet' }).click();
  await expect(
    page.locator('[role="row"][data-number="2"] [data-testid="ai-badge"]'),
  ).toBeVisible();
  await shot(page, 'cue-sheet');
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Cue Editor/ }).click();
  await expect(page.getByRole('region', { name: 'AI change waiting for review' })).toBeVisible();
  await shot(page, 'cue-editor-banner');

  // Approve all asks first.
  await page.getByRole('tab', { name: /AI Review/ }).click();
  await page.getByRole('button', { name: /Approve all/ }).click();
  await shot(page, 'approve-all');
  await page.getByRole('dialog').getByRole('button', { name: 'Approve all' }).click();
  await expect(page.getByTestId('review-empty')).toBeVisible();
  await expect(page.getByRole('button', { name: /AI: \d+ to review/ })).toHaveCount(0);
  await shot(page, 'empty');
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
