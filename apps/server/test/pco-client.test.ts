import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PcoClient, PcoError } from '../src/integrations/pco/pco-client.js';
import { cueNameFor, cueNotesFor, mapPlanItems } from '../src/integrations/pco/plan-mapping.js';
import { disposeAll } from './helpers.js';
import { MockPco, sundayPlan, sundayServiceTypes } from './pco-mock.js';

afterEach(disposeAll);

async function setup(options: { maxRetries?: number } = {}) {
  const mock = await new MockPco().start();
  mock.serviceTypes = sundayServiceTypes();
  const sleeps: number[] = [];
  const client = new PcoClient({
    appId: mock.appId,
    secret: mock.secret,
    baseUrl: mock.url,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...options,
  });
  return { mock, client, sleeps };
}

describe('PCO client', () => {
  it('authenticates with HTTP Basic (Application ID : Secret) and tests the token', async () => {
    const { mock, client } = await setup();
    expect(await client.test()).toEqual({ organization: 'Grace Community Church' });
    expect(mock.requests[0]?.authorization).toBe(mock.expectedAuthorization);
    expect(mock.requests[0]?.path).toBe('/services/v2');
  });

  it('turns a 401 into "Planning Center rejected the token"', async () => {
    const { mock, client } = await setup();
    mock.rejectAll = true;
    const error = await client.listServiceTypes().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PcoError);
    expect((error as PcoError).kind).toBe('auth');
    expect((error as PcoError).message).toBe('Planning Center rejected the token');
    expect((error as PcoError).message).not.toContain(mock.secret);
  });

  it('lists non-archived service types and follows pagination', async () => {
    const { mock, client } = await setup();
    mock.pageSize = 1;
    const types = await client.listServiceTypes();
    expect(types.map((t) => t.name)).toEqual(['Sunday Morning', 'Wednesday Youth']);
    // 3 service types, one per page -> 3 requests.
    expect(mock.requests.filter((r) => r.path === '/services/v2/service_types')).toHaveLength(3);
  });

  it('lists upcoming plans soonest first with title, series, date and item count', async () => {
    const { mock, client } = await setup();
    const plans = await client.listPlans('1001', { future: true });
    expect(plans).toEqual([
      {
        id: '5001',
        title: 'Advent 1',
        seriesTitle: 'Hope',
        date: '2026-11-29T10:00:00Z',
        datesText: 'November 29, 2026',
        itemsCount: 12,
        totalLengthSec: 300 + 180 + 270 + 300 + 120 + 1800 + 240 + 240 + 600,
      },
    ]);
    expect(mock.requests.at(-1)?.query).toMatchObject({ filter: 'future', order: 'sort_date' });
    const past = await client.listPlans('1001', { future: false });
    expect(past.map((p) => p.id)).toEqual(['5001', '5000']);
  });

  it('retries a 429 after Retry-After, and gives up with a clear error', async () => {
    const { mock, client, sleeps } = await setup();
    mock.rateLimit = { count: 2, retryAfter: '3' };
    expect(await client.listServiceTypes()).toHaveLength(2);
    expect(sleeps).toEqual([3000, 3000]);

    const strict = await setup({ maxRetries: 1 });
    strict.mock.rateLimit = { count: 5, retryAfter: '4' };
    const error = await strict.client.listServiceTypes().catch((e: unknown) => e);
    expect((error as PcoError).kind).toBe('rate_limited');
    expect((error as PcoError).retryAfterSec).toBe(4);
    expect(strict.sleeps).toEqual([4000]);
  });

  it('maps 404 and refuses links to another origin', async () => {
    const { mock, client } = await setup();
    await expect(client.listItems('1001', '999999')).rejects.toMatchObject({ kind: 'not_found' });

    const evil = new PcoClient({
      appId: mock.appId,
      secret: mock.secret,
      baseUrl: mock.url,
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ data: [], links: { next: 'http://evil.example/steal' } }), {
            status: 200,
          }),
        ),
    });
    await expect(evil.listServiceTypes()).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('reports network failures and timeouts without leaking credentials', async () => {
    const down = new PcoClient({
      appId: 'a',
      secret: 'topsecret',
      baseUrl: 'http://127.0.0.1:1',
    });
    const error = await down.test().catch((e: unknown) => e);
    expect((error as PcoError).kind).toBe('network');
    expect((error as PcoError).message).not.toContain('topsecret');

    const slow = new PcoClient({
      appId: 'a',
      secret: 'topsecret',
      baseUrl: 'http://127.0.0.1:1',
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await expect(slow.test()).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('gives up on an answer that stalls or breaks off half way', async () => {
    let half = 0;
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"data":');
      if (half++ > 0) setTimeout(() => response.destroy(), 20);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const client = (timeoutMs: number) =>
      new PcoClient({ appId: 'a', secret: 'b', baseUrl: `http://127.0.0.1:${port}`, timeoutMs });
    try {
      await expect(client(200).test()).rejects.toMatchObject({ kind: 'timeout' });
      await expect(client(5000).test()).rejects.toMatchObject({ kind: 'network' });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('rejects responses that are not JSON:API', async () => {
    const bad = new PcoClient({
      appId: 'a',
      secret: 'b',
      baseUrl: 'http://127.0.0.1:1',
      fetch: () => Promise.resolve(new Response(JSON.stringify({ nope: true }), { status: 200 })),
    });
    await expect(bad.listServiceTypes()).rejects.toMatchObject({ kind: 'protocol' });
  });

  it('normalizes plan items: types, positions, keys, notes and order', async () => {
    const { mock, client } = await setup();
    mock.pageSize = 5; // 12 items over 3 pages
    const items = await client.listItems('1001', '5001');
    expect(items).toHaveLength(12);
    expect(items.map((i) => i.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(items[0]).toEqual({
      id: '9001',
      sequence: 1,
      title: 'Pre-Service Countdown',
      type: 'media',
      length: 300,
      description: '5 minute countdown video',
      servicePosition: 'pre',
      notes: [{ category: 'Lighting', text: 'House to half, stage warm wash' }],
    });
    expect(items[1]).toMatchObject({ type: 'header', title: 'Welcome', length: 0, notes: [] });
    // Key from the item, then from the arrangement.
    expect(items[4]).toMatchObject({ songKey: 'G' });
    expect(items[4]?.notes).toEqual([
      { category: 'Lighting', text: 'Slow build to bridge' },
      { category: 'Audio', text: 'Acoustic intro' },
    ]);
    expect(items[5]).toMatchObject({ songKey: 'D' });
    expect(items[11]?.servicePosition).toBe('post');
    // include=song,arrangement,item_notes was requested.
    const itemRequest = mock.requests.find((r) => r.path.endsWith('/items'));
    expect(itemRequest?.query['include']).toBe('song,arrangement,item_notes');
  });
});

describe('plan mapping', () => {
  const items = [...Array.from({ length: 1 }, () => sundayPlan().items)][0] as ReturnType<
    typeof sundayPlan
  >['items'];
  const normalized = items.map((i) => ({
    id: i.id,
    sequence: i.sequence,
    title: i.title ?? '',
    type: i.item_type,
    length: i.length ?? 0,
    description: i.description ?? '',
    servicePosition: i.service_position ?? ('during' as const),
    ...(i.key_name ? { songKey: i.key_name } : {}),
    notes: (i.notes ?? []).map((n) => ({ category: n.category, text: n.content })),
  }));
  const base = {
    includeHeaders: true,
    includePrePost: true,
    notes: 'both' as const,
    songKey: false,
  };

  it('names headers with dashes and optionally suffixes the song key', () => {
    expect(cueNameFor(normalized[1]!, base)).toBe('— Welcome —');
    expect(cueNameFor(normalized[4]!, { songKey: true })).toBe('Amazing Grace (G)');
    expect(cueNameFor(normalized[4]!, { songKey: false })).toBe('Amazing Grace');
    expect(cueNameFor({ ...normalized[2]!, title: '' }, base)).toBe('Item');
  });

  it('builds notes per mode and category filter', () => {
    const song = normalized[4]!;
    expect(cueNotesFor(song, { notes: 'none' })).toBeUndefined();
    expect(cueNotesFor(song, { notes: 'description' })).toBeUndefined();
    expect(cueNotesFor(song, { notes: 'notes' })).toBe(
      'Lighting: Slow build to bridge\nAudio: Acoustic intro',
    );
    expect(cueNotesFor(song, { notes: 'notes', noteCategories: ['lighting'] })).toBe(
      'Lighting: Slow build to bridge',
    );
    expect(cueNotesFor(normalized[6]!, { notes: 'both' })).toBe(
      'Prayer, low wash\n\nLighting: Dim to 30%',
    );
  });

  it('skips headers and pre/post items on request and reports how many', () => {
    expect(mapPlanItems(normalized, base).drafts).toHaveLength(12);
    const noHeaders = mapPlanItems(normalized, { ...base, includeHeaders: false });
    expect(noHeaders.drafts).toHaveLength(9);
    expect(noHeaders.skippedHeaders).toBe(3);
    const during = mapPlanItems(normalized, { ...base, includePrePost: false });
    expect(during.skippedPrePost).toBe(2);
    expect(during.drafts.map((d) => d.itemId)).not.toContain('9001');
    expect(during.drafts.map((d) => d.itemId)).not.toContain('9012');
  });
});
