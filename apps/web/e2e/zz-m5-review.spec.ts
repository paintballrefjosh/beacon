import { mkdirSync } from 'node:fs';
import { BeaconClient } from '@beacon/client';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { BASE, dmx, seedService } from './m4-seed.js';

/**
 * M5 exit: "An AI client builds a look in blind and records it as a cue; user previews and
 * approves." An API token (the AI) talks raw MCP JSON-RPC to `POST /mcp`: `initialize`, then
 * `tools/call` for `create_look` and `record_cue`. A person in the browser then sees the toast
 * and badges, opens AI Review, previews the cue in the 2D plan (the DMX output does not move),
 * approves it, and a jump to the cue puts exactly its look on the DMX output.
 *
 * Skipped while the server has no `GET /reviews` (the AI review flow is not built in yet).
 */

const SHOTS = process.env['E2E_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/m5-${name}.png` });
}

async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.goto('/');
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

async function hasReviewsEndpoint(client: BeaconClient): Promise<boolean> {
  const cookie = client.cookieHeader;
  const response = await fetch(`${BASE}/api/v1/reviews`, cookie ? { headers: { cookie } } : {});
  return response.status !== 404;
}

// ---- a minimal MCP client (Streamable HTTP, JSON-RPC 2.0) ---------------------------------

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { properties?: Record<string, unknown> };
}

class McpClient {
  #id = 0;
  #session: string | null = null;
  constructor(private readonly token: string) {}

  async #post(body: unknown): Promise<{ status: number; message: Record<string, unknown> | null }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.token}`,
    };
    if (this.#session) headers['mcp-session-id'] = this.#session;
    const response = await fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    this.#session = response.headers.get('mcp-session-id') ?? this.#session;
    const text = await response.text();
    if (!text) return { status: response.status, message: null };
    // Either a JSON body or an SSE stream whose `data:` lines hold the JSON-RPC message.
    const json = response.headers.get('content-type')?.includes('text/event-stream')
      ? text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trim())
          .at(-1)
      : text;
    return {
      status: response.status,
      message: json ? (JSON.parse(json) as Record<string, unknown>) : null,
    };
  }

  async request(method: string, params: unknown = {}): Promise<Record<string, unknown>> {
    const { message } = await this.#post({ jsonrpc: '2.0', id: ++this.#id, method, params });
    if (!message || message['error']) {
      throw new Error(`MCP ${method} failed: ${JSON.stringify(message)}`);
    }
    return (message['result'] ?? {}) as Record<string, unknown>;
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'beacon-e2e', version: '0.0.0' },
    });
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async tools(): Promise<McpTool[]> {
    return ((await this.request('tools/list')) as { tools: McpTool[] }).tools;
  }

  async call(tool: McpTool, args: Record<string, unknown>): Promise<unknown> {
    // Only pass arguments the tool declares, so a renamed optional field does not fail the run.
    const known = tool.inputSchema?.properties;
    const filtered = known
      ? Object.fromEntries(Object.entries(args).filter(([key]) => key in known))
      : args;
    const result = await this.request('tools/call', { name: tool.name, arguments: filtered });
    if (result['isError'])
      throw new Error(`MCP tool ${tool.name} failed: ${JSON.stringify(result)}`);
    return result;
  }
}

const idList = (items: { id: string }[]) => items.map((item) => item.id);

test('an AI builds a look blind and records it; the user previews and approves it', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const admin = await adminClient();
  test.skip(!(await hasReviewsEndpoint(admin)), 'the server has no GET /reviews yet');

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
  const created = (await admin.rawCommand('token.create', {
    name: 'AI assistant',
    role: 'programmer',
  })) as { secret: string };
  const mcp = new McpClient(created.secret);
  await mcp.initialize();
  const tools = await mcp.tools();
  const byName = (pattern: RegExp): McpTool => {
    const found = tools.find((tool) => pattern.test(tool.name));
    if (!found)
      throw new Error(`no MCP tool matching ${pattern}: ${tools.map((t) => t.name).join(', ')}`);
    return found;
  };
  const lookTargets = fixtureIds.slice(0, 2);
  await mcp.call(byName(/create_look$/), {
    fixtureIds: lookTargets,
    fixtures: lookTargets,
    intensity: 0.7,
    level: 0.7,
    color: 'blue',
  });
  await mcp.call(byName(/record_cue$/), {
    cuelistId,
    cueNumber: '10',
    name: 'Quiet blue',
  });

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
  await expect(page.getByTestId('plan-preview-badge')).toBeVisible();
  await expect(page.getByTestId('plan-preview-label')).toContainText('Cue 10');
  await expect(page.locator('li[data-fixture-id]').first()).toBeVisible();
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
  const order = idList(await getJson<{ id: string }[]>(admin, '/fixtures'));
  const expected = order.map((id) => {
    const value = recorded?.values[id]?.['Dimmer']?.value;
    return value === undefined ? 0 : Math.round(value * 255);
  });
  expect(expected.some((level) => level > 0)).toBe(true);
  await admin.rawCommand('cuelist.jump', { cuelistId, cueNumber: '10' });
  await expect
    .poll(async () => (await dmx(admin)).slice(0, expected.length), { timeout: 15_000 })
    .toEqual(expected);

  await admin.rawCommand('cuelist.release', { cuelistId }).catch(() => undefined);
  await forgetLayouts();
});
