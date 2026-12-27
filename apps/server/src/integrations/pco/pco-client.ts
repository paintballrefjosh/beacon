import { z } from 'zod';
import type { PcoPlanItem, PcoPlanSummary, PcoServiceType } from '@beacon/core';

/**
 * A minimal, typed client for the Planning Center Services API (v2, JSON:API). It reads service
 * types, plans and plan items; it never writes to Planning Center.
 *
 * - Authentication: a Personal Access Token as HTTP Basic (`Application ID : Secret`). OAuth is
 *   future work.
 * - Credentials are only ever sent to the configured base URL's own origin: redirects are not
 *   followed and a `links.next` pointing elsewhere is refused.
 * - Rate limit: HTTP 429 is retried after the `Retry-After` delay (capped), a few times.
 * - Every response is parsed with zod; an unexpected shape is a `protocol` error.
 */

export const PCO_DEFAULT_BASE_URL = 'https://api.planningcenteronline.com';

export type PcoErrorKind =
  /** HTTP 401: the token (Application ID / Secret) was rejected. */
  | 'auth'
  /** HTTP 403: the token is valid but may not do this. */
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'
  | 'timeout'
  /** The request never got an HTTP answer (offline, DNS, refused). */
  | 'network'
  /** Any other HTTP failure (5xx, unexpected 4xx). */
  | 'upstream'
  /** An answer that is not the JSON:API we expect. */
  | 'protocol';

/** A failure talking to Planning Center. Its message never contains the credentials. */
export class PcoError extends Error {
  readonly kind: PcoErrorKind;
  readonly status: number | undefined;
  readonly retryAfterSec: number | undefined;

  constructor(
    kind: PcoErrorKind,
    message: string,
    extra: { status?: number; retryAfterSec?: number } = {},
  ) {
    super(message);
    this.name = 'PcoError';
    this.kind = kind;
    this.status = extra.status;
    this.retryAfterSec = extra.retryAfterSec;
  }
}

export type PcoFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface PcoClientOptions {
  appId: string;
  secret: string;
  /** Default {@link PCO_DEFAULT_BASE_URL}. Overridden by tests and `BEACON_PCO_BASE_URL`. */
  baseUrl?: string;
  fetch?: PcoFetch;
  /** Per request, from asking to the last byte of the answer. Default 15 s. */
  timeoutMs?: number;
  /** Retries after a 429 or a 502/503/504 (per request). Default 3. */
  maxRetries?: number;
  /** Longest wait for one retry, whatever `Retry-After` says. Default 60 s. */
  maxRetryDelayMs?: number;
  /** Replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Wire shapes (JSON:API). Lenient: unknown fields are ignored, almost everything is optional.
// ---------------------------------------------------------------------------

const relationshipSchema = z.looseObject({
  data: z
    .union([
      z.looseObject({ type: z.string(), id: z.string() }),
      z.array(z.looseObject({ type: z.string(), id: z.string() })),
      z.null(),
    ])
    .optional(),
});

const resourceSchema = z.looseObject({
  type: z.string(),
  id: z.string(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  relationships: z.record(z.string(), relationshipSchema).optional(),
});
type Resource = z.infer<typeof resourceSchema>;

const pageSchema = z.looseObject({
  data: z.array(resourceSchema),
  included: z.array(resourceSchema).optional(),
  links: z.looseObject({ next: z.string().nullish() }).optional(),
});

const singleSchema = z.looseObject({ data: resourceSchema });

const str = z.string().nullish();
const num = z.number().nullish();

const serviceTypeAttrs = z.looseObject({
  name: str,
  frequency: str,
  archived_at: str,
});
const planAttrs = z.looseObject({
  title: str,
  series_title: str,
  dates: str,
  sort_date: str,
  items_count: num,
  total_length: num,
});
const itemAttrs = z.looseObject({
  title: str,
  item_type: str,
  sequence: num,
  length: num,
  description: str,
  service_position: str,
  key_name: str,
});
const itemNoteAttrs = z.looseObject({ category_name: str, content: str });
const songAttrs = z.looseObject({ title: str });
const arrangementAttrs = z.looseObject({ chord_chart_key: str });
const organizationAttrs = z.looseObject({ name: str });

function attrs<S extends z.ZodType>(schema: S, resource: Resource, what: string): z.output<S> {
  const parsed = schema.safeParse(resource.attributes ?? {});
  if (!parsed.success) {
    throw new PcoError('protocol', `Unexpected ${what} from Planning Center`);
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Normalization (exported for tests)
// ---------------------------------------------------------------------------

export function normalizeServiceType(resource: Resource): PcoServiceType | null {
  const a = attrs(serviceTypeAttrs, resource, 'service type');
  if (a.archived_at) return null;
  return { id: resource.id, name: a.name ?? '', frequency: a.frequency ?? null };
}

export function normalizePlan(resource: Resource): PcoPlanSummary {
  const a = attrs(planAttrs, resource, 'plan');
  return {
    id: resource.id,
    title: a.title ?? '',
    seriesTitle: a.series_title ?? null,
    date: a.sort_date ?? null,
    datesText: a.dates ?? null,
    itemsCount: Math.max(0, Math.round(a.items_count ?? 0)),
    totalLengthSec: Math.max(0, a.total_length ?? 0),
  };
}

const ITEM_TYPES = new Set(['song', 'header', 'media', 'item']);
const POSITIONS = new Set(['pre', 'during', 'post']);

function relatedIds(resource: Resource, name: string): string[] {
  const data = resource.relationships?.[name]?.data;
  if (!data) return [];
  return (Array.isArray(data) ? data : [data]).map((d) => d.id);
}

/**
 * Plan items in plan order. `included` holds the sideloaded songs, arrangements and item notes
 * (`include=song,arrangement,item_notes`).
 */
export function normalizeItems(
  items: readonly Resource[],
  included: readonly Resource[],
): PcoPlanItem[] {
  const byTypeId = new Map<string, Resource>();
  for (const r of included) byTypeId.set(`${r.type}:${r.id}`, r);
  const notesByItem = new Map<string, Resource[]>();
  for (const r of included) {
    if (r.type !== 'ItemNote') continue;
    for (const itemId of relatedIds(r, 'item')) {
      const list = notesByItem.get(itemId) ?? [];
      list.push(r);
      notesByItem.set(itemId, list);
    }
  }

  const normalized = items.map((resource, index): PcoPlanItem => {
    const a = attrs(itemAttrs, resource, 'plan item');
    const type = ITEM_TYPES.has(a.item_type ?? '') ? (a.item_type as PcoPlanItem['type']) : 'item';
    const song = relatedIds(resource, 'song')
      .map((id) => byTypeId.get(`Song:${id}`))
      .find((r): r is Resource => r !== undefined);
    const arrangement = relatedIds(resource, 'arrangement')
      .map((id) => byTypeId.get(`Arrangement:${id}`))
      .find((r): r is Resource => r !== undefined);

    const noteResources = new Map<string, Resource>();
    for (const id of relatedIds(resource, 'item_notes')) {
      const note = byTypeId.get(`ItemNote:${id}`);
      if (note) noteResources.set(note.id, note);
    }
    for (const note of notesByItem.get(resource.id) ?? []) noteResources.set(note.id, note);

    const title =
      (a.title ?? '').trim() || (song ? (attrs(songAttrs, song, 'song').title ?? '') : '');
    const key =
      (a.key_name ?? '').trim() ||
      (arrangement
        ? (attrs(arrangementAttrs, arrangement, 'arrangement').chord_chart_key ?? '')
        : ''
      ).trim();

    return {
      id: resource.id,
      sequence: Math.round(a.sequence ?? index + 1),
      title: title.trim(),
      type,
      length: Math.max(0, a.length ?? 0),
      description: (a.description ?? '').trim(),
      servicePosition: POSITIONS.has(a.service_position ?? '')
        ? (a.service_position as PcoPlanItem['servicePosition'])
        : 'during',
      ...(key ? { songKey: key } : {}),
      notes: [...noteResources.values()].flatMap((note) => {
        const n = attrs(itemNoteAttrs, note, 'item note');
        const text = (n.content ?? '').trim();
        return text ? [{ category: (n.category_name ?? '').trim(), text }] : [];
      }),
    };
  });
  // Plan order is the `sequence` the API reports; keep the response order for equal values.
  return normalized
    .map((item, index) => ({ item, index }))
    .sort((x, y) => x.item.sequence - y.item.sequence || x.index - y.index)
    .map((x) => x.item);
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const MAX_PAGES = 50;
const PER_PAGE = 100;
const TOO_SLOW = 'Planning Center did not answer in time';
const RETRYABLE_STATUS = new Set([502, 503, 504]);

function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, (date - now) / 1000);
}

export class PcoClient {
  readonly #base: URL;
  readonly #authorization: string;
  readonly #fetch: PcoFetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #maxRetryDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;

  constructor(options: PcoClientOptions) {
    this.#base = new URL(options.baseUrl ?? PCO_DEFAULT_BASE_URL);
    this.#authorization = `Basic ${Buffer.from(`${options.appId}:${options.secret}`).toString('base64')}`;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#maxRetries = options.maxRetries ?? 3;
    this.#maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** One GET with timeout, 429/5xx retry and error mapping. Returns the parsed JSON body. */
  async #get(target: URL): Promise<unknown> {
    if (target.origin !== this.#base.origin) {
      throw new PcoError(
        'protocol',
        'Planning Center sent a link to another server; refusing to follow it',
      );
    }
    for (let attempt = 0; ; attempt++) {
      // Not cleared once the headers are in: the rest of the answer may stall as well.
      const signal = AbortSignal.timeout(this.#timeoutMs);
      let response: Response;
      try {
        response = await this.#fetch(target.toString(), {
          method: 'GET',
          headers: {
            accept: 'application/json',
            authorization: this.#authorization,
            'user-agent': 'Beacon-Lighting',
          },
          redirect: 'manual',
          signal,
        });
      } catch {
        throw signal.aborted
          ? new PcoError('timeout', TOO_SLOW)
          : new PcoError('network', 'Cannot reach Planning Center');
      }

      const { status } = response;
      if (status === 429 || RETRYABLE_STATUS.has(status)) {
        const retryAfter = parseRetryAfter(response.headers.get('retry-after'), Date.now());
        await response.body?.cancel().catch(() => undefined);
        const waitSec = retryAfter ?? Math.min(2 ** attempt, this.#maxRetryDelayMs / 1000);
        if (attempt >= this.#maxRetries || waitSec * 1000 > this.#maxRetryDelayMs) {
          throw status === 429
            ? new PcoError(
                'rate_limited',
                `Planning Center is rate limiting requests; try again in ${Math.ceil(waitSec)} s`,
                { status, retryAfterSec: Math.ceil(waitSec) },
              )
            : new PcoError('upstream', `Planning Center is unavailable (HTTP ${status})`, {
                status,
              });
        }
        await this.#sleep(waitSec * 1000);
        continue;
      }
      if (status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new PcoError('auth', 'Planning Center rejected the token', { status });
      }
      if (status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new PcoError(
          'forbidden',
          'Planning Center denied access: the token cannot read Services data',
          { status },
        );
      }
      if (status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw new PcoError('not_found', 'Planning Center does not have that resource', { status });
      }
      if (status >= 300) {
        await response.body?.cancel().catch(() => undefined);
        throw new PcoError('upstream', `Planning Center answered HTTP ${status}`, { status });
      }
      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (signal.aborted) throw new PcoError('timeout', TOO_SLOW);
        // Cut off half way, as opposed to complete but not JSON.
        if (!(error instanceof SyntaxError)) {
          throw new PcoError('network', 'The connection to Planning Center was lost');
        }
        throw new PcoError('protocol', 'Planning Center sent a response that is not JSON');
      }
      return body;
    }
  }

  #url(path: string, query: Record<string, string | number | undefined> = {}): URL {
    const url = new URL(path, this.#base);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    return url;
  }

  /** Follow `links.next` until `limit` resources are collected (or the pages run out). */
  async #getAll(
    first: URL,
    limit = Number.POSITIVE_INFINITY,
  ): Promise<{ data: Resource[]; included: Resource[] }> {
    const data: Resource[] = [];
    const included: Resource[] = [];
    let next: URL | null = first;
    for (let page = 0; next && page < MAX_PAGES && data.length < limit; page++) {
      const body: unknown = await this.#get(next);
      const parsed = pageSchema.safeParse(body);
      if (!parsed.success)
        throw new PcoError('protocol', 'Unexpected response from Planning Center');
      data.push(...parsed.data.data);
      included.push(...(parsed.data.included ?? []));
      const link: string | null | undefined = parsed.data.links?.next;
      next = link ? new URL(link, this.#base) : null;
    }
    return { data: data.slice(0, limit), included };
  }

  // ---- API ------------------------------------------------------------------------------------

  /** Check the token: the name of the Planning Center organization, if the API tells. */
  async test(): Promise<{ organization: string | null }> {
    const body = await this.#get(this.#url('/services/v2'));
    const parsed = singleSchema.safeParse(body);
    if (!parsed.success) throw new PcoError('protocol', 'Unexpected response from Planning Center');
    const name = attrs(organizationAttrs, parsed.data.data, 'organization').name;
    return { organization: name ?? null };
  }

  async listServiceTypes(): Promise<PcoServiceType[]> {
    const { data } = await this.#getAll(
      this.#url('/services/v2/service_types', { per_page: PER_PAGE }),
    );
    return data.flatMap((r) => {
      const type = normalizeServiceType(r);
      return type ? [type] : [];
    });
  }

  /**
   * Plans of a service type: upcoming ones soonest first (`future`), or the most recent first.
   * At most `limit` plans (default 25).
   */
  async listPlans(
    serviceTypeId: string,
    options: { future?: boolean; limit?: number } = {},
  ): Promise<PcoPlanSummary[]> {
    const future = options.future ?? true;
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const url = this.#url(`/services/v2/service_types/${serviceTypeId}/plans`, {
      per_page: Math.min(limit, PER_PAGE),
      ...(future ? { filter: 'future', order: 'sort_date' } : { order: '-sort_date' }),
    });
    const { data } = await this.#getAll(url, limit);
    return data.map(normalizePlan);
  }

  async getPlan(serviceTypeId: string, planId: string): Promise<PcoPlanSummary> {
    const body = await this.#get(
      this.#url(`/services/v2/service_types/${serviceTypeId}/plans/${planId}`),
    );
    const parsed = singleSchema.safeParse(body);
    if (!parsed.success) throw new PcoError('protocol', 'Unexpected response from Planning Center');
    return normalizePlan(parsed.data.data);
  }

  /** All items of a plan in plan order, with song keys and item notes. */
  async listItems(serviceTypeId: string, planId: string): Promise<PcoPlanItem[]> {
    const url = this.#url(`/services/v2/service_types/${serviceTypeId}/plans/${planId}/items`, {
      include: 'song,arrangement,item_notes',
      per_page: PER_PAGE,
    });
    const { data, included } = await this.#getAll(url);
    return normalizeItems(data, included);
  }
}
