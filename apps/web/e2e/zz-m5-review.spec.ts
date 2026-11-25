import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { BASE, dmx, seedService } from './m4-seed.js';
import { McpClient } from './m5-mcp.js';
import type { McpTool } from './m5-mcp.js';

/**
 * M5 exit: "An AI client builds a look in blind and records it as a cue; user previews and
 * approves." An API token (the AI) talks raw MCP JSON-RPC to `POST /mcp`: `initialize`, then
 * `tools/call` for `create_look` and `record_cue`. A person in the browser then sees the toast
 * and badges, opens AI Review, previews the cue in the 2D plan (the DMX output does not move),
 * approves it, and a jump to the cue puts exactly its look on the DMX output.
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m5-real-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/#/custom');
  await page.getByLabel('Name').fill(name);
  for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function adminClient(): Promise<BeaconClient> {
  const client = new BeaconClient({ baseUrl: BASE });
  await client.login({ name: 'Admin', pin: '1234' });
  await client.rawCommand('show.unlock', {}).catch(() => undefined);
  return client;
}

/** A GET of the REST API as the signed-in client (its session cookie), parsed but not validated. */
async function getJson<T>(client: BeaconClient, path: string): Promise<T> {
  const cookie = client.cookieHeader;
  const response = await fetch(`${BASE}/api/v1${path}`, cookie ? { headers: { cookie } } : {});
  if (!response.ok) throw new Error(`GET ${path} failed: HTTP ${response.status}`);
  return (await response.json()) as T;
}

const idList = (items: { id: string }[]) => items.map((item) => item.id);

test('an AI builds a look blind and records it; the user previews and approves it', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const admin = await adminClient();

  const { fixtureIds, cuelistId } = await seedService();
  const forgetLayouts = async () => {
    for (const mine of await admin.listLayouts()) {
      if (mine.scope === 'user') await admin.deleteLayout(mine.id);
    }
  };
  await forgetLayouts();

  // The human is already at the console when the AI starts to work.
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'Admin', '1234');
  await expect(page.getByRole('button', { name: 'Add panel' })).toBeVisible();

  // ---- the AI: a token with the Programmer role, then raw MCP --------------------------------
  const silence = await dmx(admin);
  const created = (await admin.rawCommand('token.create', {
    name: 'AI assistant',
    role: 'programmer',
  })) as { secret: string };
  const mcp = new McpClient(created.secret);
  await mcp.initialize();
  const tools = await mcp.tools();
  // `tools/list` only locates the tools (and checks they take the documented arguments); the
  // arguments themselves are the documented ones (apps/server/src/mcp/tools-write.ts).
  const tool = (name: string, ...args: string[]): McpTool => {
    const found = tools.find((candidate) => candidate.name === name);
    if (!found) throw new Error(`no MCP tool ${name}: ${tools.map((t) => t.name).join(', ')}`);
    const declared = Object.keys(found.inputSchema?.properties ?? {});
    for (const arg of args) expect(declared, `${name} takes "${arg}"`).toContain(arg);
    return found;
  };
  // "Front wash at 70 %": every dimmer of the show (the targets are fixture numbers or "all").
  const look = (await mcp.call(tool('create_look', 'targets', 'intensity'), {
    targets: ['all'],
    intensity: 70,
  })) as { structuredContent?: { mode?: string } };
  expect(look.structuredContent?.mode).toBe('blind');
  const quiet = silence;
  await mcp.call(tool('record_cue', 'cuelist', 'cueNumber', 'name'), {
    cuelist: cuelistId,
    cueNumber: '10',
    name: 'Quiet blue',
    fadeSec: 0,
  });
  expect(await dmx(admin)).toEqual(quiet);

  // ---- the human: toast, top bar button, badges ------------------------------------------------
  const toast = page.getByRole('status').filter({ hasText: /AI assistant (recorded|changed) Cue/ });
  await expect(toast.first()).toBeVisible();
  await expect(toast.first()).toContainText('review');
  await shot(page, 'toast');
  await expect(page.getByRole('button', { name: /AI: \d+ to review/ })).toBeVisible();

  // The Review action opens AI Review.
  await toast.first().getByRole('button', { name: 'Review' }).click();
  const list = page.getByRole('list', { name: 'AI changes waiting for review' });
  await expect(list).toBeVisible();
  const item = list.getByRole('button').filter({ hasText: 'Quiet blue' });
  await expect(item).toContainText('New cue');
  await item.click();
  await expect(page.getByTestId('review-diff')).toContainText('created this cue');
  await shot(page, 'ai-review');

  // ---- preview in the 2D plan: the plan shows it, the DMX output does not move -----------------
  const before = await dmx(admin);
  await page.getByRole('button', { name: 'Preview this change' }).click();
  await expect(page.getByTestId('plan-view-label')).toHaveAttribute('data-state', 'requested');
  await expect(page.getByTestId('plan-view-label')).toContainText('Cue 10');
  await expect(page.getByTestId('plan-view-label-show-stage')).toBeVisible();
  // The plan's per-fixture list (an accessibility mirror of the canvas) carries the preview.
  await expect
    .poll(async () =>
      page
        .locator('li[data-fixture-id]')
        .evaluateAll((rows) => rows.some((row) => Number(row.getAttribute('data-intensity')) > 0)),
    )
    .toBe(true);
  await shot(page, 'plan-preview');
  expect(await dmx(admin)).toEqual(before);

  // The Cue Sheet marks the cue; approve it from AI Review.
  await page.getByRole('tab', { name: /AI Review/ }).click();
  await page.getByRole('button', { name: 'Approve Cue 10' }).click();
  await expect(page.getByTestId('review-empty')).toBeVisible();
  await expect(page.getByRole('button', { name: /AI: \d+ to review/ })).toHaveCount(0);
  await shot(page, 'approved');
  const reviews = await getJson<{ items: unknown[] }>(admin, '/reviews');
  expect(reviews.items).toHaveLength(0);

  // ---- GO: the recorded look is on the DMX output --------------------------------------------
  const cuelist = await getJson<{
    cues: { number: string; values: Record<string, Record<string, { value?: number }>> }[];
  }>(admin, `/cuelists/${cuelistId}`);
  const recorded = cuelist.cues.find((cue) => cue.number === '10');
  expect(recorded).toBeTruthy();
  // Seventy percent on every dimmer of the show.
  const order = idList(await getJson<{ id: string }[]>(admin, '/fixtures'));
  expect(order).toHaveLength(fixtureIds.length);
  for (const id of order) expect(recorded?.values[id]?.['Dimmer']?.value).toBeCloseTo(0.7, 2);
  const expected = order.map(() => 178);
  await admin.rawCommand('cuelist.jump', { cuelistId, cueNumber: '10' });
  await expect
    .poll(async () => (await dmx(admin)).slice(0, expected.length), { timeout: 15_000 })
    .toEqual(expected);

  await admin.rawCommand('cuelist.release', { cuelistId }).catch(() => undefined);
  await forgetLayouts();
});
