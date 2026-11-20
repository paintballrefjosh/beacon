// Copied from apps/server/test/pco-mock.ts (the Planning Center stand-in used by the server tests),
// minus its test-harness dispose hook: the e2e specs stop it themselves.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A local stand-in for the Planning Center Services API (api.planningcenteronline.com/services/v2),
 * built from the documented JSON:API shapes. Tests never contact the real API.
 */

export interface MockNote {
  category: string;
  content: string;
}

export interface MockItem {
  id: string;
  title: string | null;
  item_type: 'song' | 'header' | 'media' | 'item';
  sequence: number;
  length?: number | null;
  description?: string | null;
  service_position?: 'pre' | 'during' | 'post' | null;
  key_name?: string | null;
  /** A song's own title / arrangement key (sideloaded via `include`). */
  song?: { id: string; title: string };
  arrangement?: { id: string; chord_chart_key: string };
  notes?: MockNote[];
}

export interface MockPlan {
  id: string;
  title: string | null;
  series_title?: string | null;
  dates?: string | null;
  sort_date?: string | null;
  items: MockItem[];
}

export interface MockServiceType {
  id: string;
  name: string;
  frequency?: string | null;
  archived_at?: string | null;
  plans: MockPlan[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  authorization: string | undefined;
}

export class MockPco {
  readonly appId = 'app-id-123';
  readonly secret = 'pco-secret-do-not-leak-0123456789';
  organization = 'Grace Community Church';
  serviceTypes: MockServiceType[] = [];
  requests: RecordedRequest[] = [];
  /** Page size (the mock honours `per_page` only up to this). */
  pageSize = 100;
  /** The next N requests answer 429 with this `Retry-After` (seconds). */
  rateLimit = { count: 0, retryAfter: '2' };
  /** Answer 401 to everything (a revoked token). */
  rejectAll = false;
  #server: Server | undefined;
  url = '';

  get expectedAuthorization(): string {
    return `Basic ${Buffer.from(`${this.appId}:${this.secret}`).toString('base64')}`;
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => this.#handle(req, res));
    await new Promise<void>((resolve) => this.#server?.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  plan(serviceTypeId: string, planId: string): MockPlan {
    const plan = this.serviceTypes
      .find((s) => s.id === serviceTypeId)
      ?.plans.find((p) => p.id === planId);
    if (!plan) throw new Error('no such mock plan');
    return plan;
  }

  #send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    res.writeHead(status, { 'content-type': 'application/vnd.api+json', ...headers });
    res.end(JSON.stringify(body));
  }

  #page<T>(
    path: string,
    query: URLSearchParams,
    all: T[],
    map: (item: T) => unknown,
    extra: (items: T[]) => Record<string, unknown> = () => ({}),
  ): Record<string, unknown> {
    const perPage = Math.min(Number(query.get('per_page') ?? 25), this.pageSize);
    const offset = Number(query.get('offset') ?? 0);
    const slice = all.slice(offset, offset + perPage);
    const next = new URLSearchParams(query);
    next.set('per_page', String(perPage));
    next.set('offset', String(offset + perPage));
    return {
      links: {
        self: `${this.url}${path}`,
        ...(offset + perPage < all.length ? { next: `${this.url}${path}?${next.toString()}` } : {}),
      },
      data: slice.map(map),
      included: [],
      meta: { total_count: all.length, count: slice.length },
      ...extra(slice),
    };
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', this.url);
    const query = Object.fromEntries(url.searchParams);
    this.requests.push({
      method: req.method ?? 'GET',
      path: url.pathname,
      query,
      authorization: req.headers.authorization,
    });
    if (this.rateLimit.count > 0) {
      this.rateLimit.count--;
      this.#send(
        res,
        429,
        { errors: [{ status: '429', title: 'Rate limit exceeded' }] },
        {
          'retry-after': this.rateLimit.retryAfter,
        },
      );
      return;
    }
    if (this.rejectAll || req.headers.authorization !== this.expectedAuthorization) {
      this.#send(res, 401, { errors: [{ status: '401', title: 'Unauthorized' }] });
      return;
    }
    const path = url.pathname;
    const notFound = () =>
      this.#send(res, 404, { errors: [{ status: '404', title: 'Not Found' }] });

    if (path === '/services/v2') {
      this.#send(res, 200, {
        data: { type: 'Organization', id: '1', attributes: { name: this.organization } },
      });
      return;
    }
    if (path === '/services/v2/service_types') {
      this.#send(
        res,
        200,
        this.#page(path, url.searchParams, this.serviceTypes, (s) => ({
          type: 'ServiceType',
          id: s.id,
          attributes: {
            name: s.name,
            frequency: s.frequency ?? null,
            archived_at: s.archived_at ?? null,
          },
        })),
      );
      return;
    }
    const plansMatch = /^\/services\/v2\/service_types\/(\w+)\/plans$/.exec(path);
    if (plansMatch) {
      const st = this.serviceTypes.find((s) => s.id === plansMatch[1]);
      if (!st) return notFound();
      let plans = [...st.plans];
      if (query['filter'] === 'future') {
        plans = plans.filter((p) => (p.sort_date ?? '') >= '2026-11-01');
      }
      plans.sort((a, b) => (a.sort_date ?? '').localeCompare(b.sort_date ?? ''));
      if (query['order'] === '-sort_date') plans.reverse();
      this.#send(
        res,
        200,
        this.#page(path, url.searchParams, plans, (p) => planResource(p)),
      );
      return;
    }
    const planMatch = /^\/services\/v2\/service_types\/(\w+)\/plans\/(\w+)$/.exec(path);
    if (planMatch) {
      const plan = this.serviceTypes
        .find((s) => s.id === planMatch[1])
        ?.plans.find((p) => p.id === planMatch[2]);
      if (!plan) return notFound();
      this.#send(res, 200, { data: planResource(plan) });
      return;
    }
    const itemsMatch = /^\/services\/v2\/service_types\/(\w+)\/plans\/(\w+)\/items$/.exec(path);
    if (itemsMatch) {
      const plan = this.serviceTypes
        .find((s) => s.id === itemsMatch[1])
        ?.plans.find((p) => p.id === itemsMatch[2]);
      if (!plan) return notFound();
      const include = (query['include'] ?? '').split(',');
      this.#send(
        res,
        200,
        this.#page(
          path,
          url.searchParams,
          plan.items,
          (item) => itemResource(item),
          (slice) => ({
            included: include.includes('item_notes') ? includedFor(slice, include) : [],
          }),
        ),
      );
      return;
    }
    notFound();
  }
}

function planResource(p: MockPlan) {
  return {
    type: 'Plan',
    id: p.id,
    attributes: {
      title: p.title,
      series_title: p.series_title ?? null,
      dates: p.dates ?? null,
      sort_date: p.sort_date ?? null,
      items_count: p.items.length,
      total_length: p.items.reduce((sum, i) => sum + (i.length ?? 0), 0),
    },
  };
}

function itemResource(i: MockItem) {
  const relationships: Record<string, unknown> = {
    item_notes: {
      data: (i.notes ?? []).map((_, n) => ({ type: 'ItemNote', id: `${i.id}-n${n}` })),
    },
    song: { data: i.song ? { type: 'Song', id: i.song.id } : null },
    arrangement: { data: i.arrangement ? { type: 'Arrangement', id: i.arrangement.id } : null },
  };
  return {
    type: 'Item',
    id: i.id,
    attributes: {
      title: i.title,
      item_type: i.item_type,
      sequence: i.sequence,
      length: i.length ?? null,
      description: i.description ?? null,
      service_position: i.service_position ?? 'during',
      key_name: i.key_name ?? null,
    },
    relationships,
  };
}

function includedFor(items: MockItem[], include: string[]) {
  const out: unknown[] = [];
  for (const i of items) {
    (i.notes ?? []).forEach((n, idx) => {
      out.push({
        type: 'ItemNote',
        id: `${i.id}-n${idx}`,
        attributes: { category_name: n.category, content: n.content },
        relationships: { item: { data: { type: 'Item', id: i.id } } },
      });
    });
    if (i.song && include.includes('song')) {
      out.push({ type: 'Song', id: i.song.id, attributes: { title: i.song.title } });
    }
    if (i.arrangement && include.includes('arrangement')) {
      out.push({
        type: 'Arrangement',
        id: i.arrangement.id,
        attributes: { chord_chart_key: i.arrangement.chord_chart_key },
      });
    }
  }
  return out;
}

/** The 12-item Sunday plan used by the M8 exit test. */
export function sundayPlan(id = '5001'): MockPlan {
  const items: MockItem[] = [
    {
      id: '9001',
      title: 'Pre-Service Countdown',
      item_type: 'media',
      sequence: 1,
      length: 300,
      service_position: 'pre',
      description: '5 minute countdown video',
      notes: [{ category: 'Lighting', content: 'House to half, stage warm wash' }],
    },
    { id: '9002', title: 'Welcome', item_type: 'header', sequence: 2 },
    {
      id: '9003',
      title: 'Welcome & Announcements',
      item_type: 'item',
      sequence: 3,
      length: 180,
      description: 'Pastor Dave',
      notes: [{ category: 'Audio', content: 'Lapel mic' }],
    },
    { id: '9004', title: 'Worship', item_type: 'header', sequence: 4 },
    {
      id: '9005',
      title: 'Amazing Grace',
      item_type: 'song',
      sequence: 5,
      length: 270,
      key_name: 'G',
      song: { id: '7001', title: 'Amazing Grace' },
      notes: [
        { category: 'Lighting', content: 'Slow build to bridge' },
        { category: 'Audio', content: 'Acoustic intro' },
      ],
    },
    {
      id: '9006',
      title: 'Great Are You Lord',
      item_type: 'song',
      sequence: 6,
      length: 300,
      song: { id: '7002', title: 'Great Are You Lord' },
      arrangement: { id: '8002', chord_chart_key: 'D' },
    },
    {
      id: '9007',
      title: 'Opening Prayer',
      item_type: 'item',
      sequence: 7,
      length: 120,
      description: 'Prayer, low wash',
      notes: [{ category: 'Lighting', content: 'Dim to 30%' }],
    },
    { id: '9008', title: 'Message', item_type: 'header', sequence: 8 },
    {
      id: '9009',
      title: 'Sermon: Hope in Advent',
      item_type: 'item',
      sequence: 9,
      length: 1800,
      description: 'Pastor Dave',
    },
    { id: '9010', title: 'Sermon Video', item_type: 'media', sequence: 10, length: 240 },
    {
      id: '9011',
      title: 'Closing Song',
      item_type: 'song',
      sequence: 11,
      length: 240,
      key_name: 'A',
    },
    {
      id: '9012',
      title: 'Post-Service Playlist',
      item_type: 'media',
      sequence: 12,
      service_position: 'post',
      length: 600,
    },
  ];
  return {
    id,
    title: 'Advent 1',
    series_title: 'Hope',
    dates: 'November 29, 2026',
    sort_date: '2026-11-29T10:00:00Z',
    items,
  };
}

export function sundayServiceTypes(): MockServiceType[] {
  return [
    {
      id: '1001',
      name: 'Sunday Morning',
      frequency: 'Weekly',
      plans: [
        sundayPlan('5001'),
        {
          id: '5000',
          title: 'Old',
          sort_date: '2026-10-04T10:00:00Z',
          dates: 'October 4, 2026',
          items: [],
        },
      ],
    },
    { id: '1002', name: 'Wednesday Youth', frequency: 'Weekly', plans: [] },
    {
      id: '1003',
      name: 'Old Service',
      frequency: null,
      archived_at: '2025-01-01T00:00:00Z',
      plans: [],
    },
  ];
}
