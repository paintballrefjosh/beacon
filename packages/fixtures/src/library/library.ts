import { fixtureProfileSchema } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { formatIssues } from '../native.js';
import { ImportError } from '../types.js';
import { LIBRARY_BUNDLE_FORMAT, libraryBundleSchema } from './types.js';
import type { LibraryIndexEntry, ManufacturerInfo, SearchOptions } from './types.js';

/** Reads the raw (unvalidated) profile JSON for an index entry. */
export type ProfileLoader = (entry: LibraryIndexEntry) => Promise<unknown>;

/** Lower-case, diacritics-free, alphanumeric-only form used for matching. */
export function normalizeForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

interface Prepared {
  entry: LibraryIndexEntry;
  manufacturer: string;
  model: string;
  short: string;
  combined: string;
  compact: string;
  manufacturerTokens: string[];
  modelTokens: string[];
  shortTokens: string[];
  categories: string[];
}

function prepare(entry: LibraryIndexEntry): Prepared {
  const manufacturer = normalizeForSearch(entry.manufacturer);
  const model = normalizeForSearch(entry.model);
  const short = normalizeForSearch(entry.shortName ?? '');
  const combined = `${manufacturer} ${model}`.trim();
  return {
    entry,
    manufacturer,
    model,
    short,
    combined,
    compact: `${combined} ${short}`.replace(/ /g, ''),
    manufacturerTokens: manufacturer.split(' ').filter(Boolean),
    modelTokens: model.split(' ').filter(Boolean),
    shortTokens: short.split(' ').filter(Boolean),
    categories: entry.categories.map((c) => c.toLowerCase()),
  };
}

function tokenScore(token: string, candidates: readonly string[]): number {
  let best = 0;
  for (const c of candidates) {
    if (c === token) return 3;
    if (c.startsWith(token)) best = Math.max(best, 2);
    else if (token.length >= 3 && c.includes(token)) best = Math.max(best, 1);
  }
  return best;
}

/** Rank one prepared entry against a normalized query; undefined when it does not match. */
function score(p: Prepared, query: string, tokens: readonly string[]): number | undefined {
  if (query === p.model || query === p.combined || (p.short !== '' && query === p.short)) {
    return 1000;
  }
  if (p.combined.startsWith(query)) return 900 - p.combined.length * 0.01;
  if (p.model.startsWith(query)) return 880 - p.combined.length * 0.01;
  let sum = 0;
  let modelHits = 0;
  for (const t of tokens) {
    const inModel = tokenScore(t, p.modelTokens);
    const s = Math.max(inModel, tokenScore(t, p.manufacturerTokens), tokenScore(t, p.shortTokens));
    if (s === 0) {
      sum = -1;
      break;
    }
    if (inModel > 0) modelHits++;
    sum += s;
  }
  if (sum >= 0) return 500 + sum * 10 + modelHits - p.combined.length * 0.01;
  // "par64" vs "par 64": compare with all spaces removed
  const compactQuery = query.replace(/ /g, '');
  if (compactQuery.length >= 3 && p.compact.includes(compactQuery)) {
    return 300 - p.combined.length * 0.01;
  }
  return undefined;
}

/**
 * A searchable fixture library backed by an index and a lazy profile loader. Browser-safe: the
 * Node filesystem loader lives in `@beacon/fixtures/node`.
 */
export class FixtureLibrary {
  private readonly prepared: Prepared[];
  private readonly byKey = new Map<string, LibraryIndexEntry>();
  private readonly rdmIndex = new Map<string, LibraryIndexEntry[]>();
  private readonly cache = new Map<string, Promise<FixtureProfile>>();
  private readonly loader: ProfileLoader;

  constructor(entries: readonly LibraryIndexEntry[], loader: ProfileLoader) {
    this.loader = loader;
    this.prepared = entries.map(prepare);
    for (const e of entries) {
      this.byKey.set(e.key, e);
      if (e.rdm) {
        const k = `${e.rdm.manufacturerId}:${e.rdm.modelId}`;
        this.rdmIndex.set(k, [...(this.rdmIndex.get(k) ?? []), e]);
      }
    }
  }

  get size(): number {
    return this.prepared.length;
  }

  entries(): LibraryIndexEntry[] {
    return this.prepared.map((p) => p.entry);
  }

  getEntry(key: string): LibraryIndexEntry | undefined {
    return this.byKey.get(key);
  }

  /**
   * Search by manufacturer + model text. Ranking: exact model / "manufacturer model" match, then
   * prefix match, then all query tokens present (exact token > token prefix > substring), then a
   * space-insensitive match. Case and diacritics are ignored.
   */
  search(query: string, options: SearchOptions = {}): LibraryIndexEntry[] {
    const limit = options.limit ?? 50;
    const q = normalizeForSearch(query);
    const tokens = q.split(' ').filter(Boolean);
    const man = options.manufacturer ? normalizeForSearch(options.manufacturer) : undefined;
    const cat = options.category?.toLowerCase().trim();

    const scored: { p: Prepared; s: number }[] = [];
    for (const p of this.prepared) {
      if (man !== undefined && p.manufacturer !== man) continue;
      if (options.source !== undefined && p.entry.source !== options.source) continue;
      if (cat !== undefined && !p.categories.includes(cat)) continue;
      if (tokens.length === 0) {
        scored.push({ p, s: 0 });
        continue;
      }
      const s = score(p, q, tokens);
      if (s !== undefined) scored.push({ p, s });
    }
    scored.sort(
      (a, b) =>
        b.s - a.s ||
        a.p.manufacturer.localeCompare(b.p.manufacturer) ||
        a.p.model.localeCompare(b.p.model, 'en', { numeric: true }),
    );
    return scored.slice(0, limit).map((x) => x.p.entry);
  }

  /** Manufacturers with their fixture counts, sorted by name. */
  listManufacturers(): ManufacturerInfo[] {
    const counts = new Map<string, ManufacturerInfo>();
    for (const { entry } of this.prepared) {
      const k = normalizeForSearch(entry.manufacturer);
      const cur = counts.get(k);
      if (cur) cur.count++;
      else counts.set(k, { name: entry.manufacturer, count: 1 });
    }
    return [...counts.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  }

  /** Index entries whose RDM manufacturer and model ids both match (SPEC §8.3 auto-match). */
  matchRdm(manufacturerId: number, modelId: number): LibraryIndexEntry[] {
    return [...(this.rdmIndex.get(`${manufacturerId}:${modelId}`) ?? [])];
  }

  /** Load (and cache) the full profile for a library key. Rejects with `ImportError`. */
  get(key: string): Promise<FixtureProfile> {
    const hit = this.cache.get(key);
    if (hit) return hit;
    const entry = this.byKey.get(key);
    const promise = entry
      ? this.loader(entry).then((raw) => {
          const parsed = fixtureProfileSchema.safeParse(raw);
          if (!parsed.success) {
            throw new ImportError(
              `library profile "${key}" is invalid: ${formatIssues(parsed.error)}`,
            );
          }
          return parsed.data;
        })
      : Promise.reject(new ImportError(`unknown library key "${key}"`));
    this.cache.set(key, promise);
    // Do not cache failures (e.g. a transient network error).
    promise.catch(() => this.cache.delete(key));
    return promise;
  }
}

/**
 * Build a loader from a JSON reader. Entries point at per-manufacturer bundle files
 * (`LibraryIndexEntry.file`); each bundle is read once.
 */
export function createBundleLoader(readJson: (path: string) => Promise<unknown>): ProfileLoader {
  const bundles = new Map<string, Promise<Record<string, unknown>>>();
  return async (entry) => {
    if (!entry.file) throw new ImportError(`library entry "${entry.key}" has no file`);
    let bundle = bundles.get(entry.file);
    if (!bundle) {
      const file = entry.file;
      bundle = readJson(file).then((raw) => {
        const parsed = libraryBundleSchema.safeParse(raw);
        if (!parsed.success) {
          throw new ImportError(
            `"${file}" is not a ${LIBRARY_BUNDLE_FORMAT} file: ${formatIssues(parsed.error)}`,
          );
        }
        return parsed.data.profiles;
      });
      bundles.set(entry.file, bundle);
      bundle.catch(() => bundles.delete(file));
    }
    const profiles = await bundle;
    const profile = profiles[entry.key];
    if (profile === undefined)
      throw new ImportError(`"${entry.key}" is missing from "${entry.file}"`);
    return profile;
  };
}

/** Minimal structural type of the global `fetch`, so this module needs no DOM typings. */
export type FetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/** Fetch-based loader for the browser: `baseUrl` is the library root (serving `index.json`). */
export function createFetchLoader(baseUrl: string, fetchFn?: FetchLike): ProfileLoader {
  const f = fetchFn ?? (globalThis as { fetch?: FetchLike }).fetch;
  if (!f) throw new Error('no fetch implementation available');
  const root = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return createBundleLoader(async (path) => {
    const res = await f(`${root}${path}`);
    if (!res.ok) throw new ImportError(`could not load "${path}" (HTTP ${res.status})`);
    return res.json();
  });
}
