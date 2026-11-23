import { describe, expect, it } from 'vitest';
import {
  FixtureLibrary,
  ImportError,
  createBundleLoader,
  createFetchLoader,
  libraryEntryFor,
  normalizeForSearch,
} from '../src/index.js';
import type { LibraryIndexEntry } from '../src/index.js';
import { loadOfl } from './helpers.js';

function entry(
  key: string,
  manufacturer: string,
  model: string,
  extra: Partial<LibraryIndexEntry> = {},
): LibraryIndexEntry {
  return {
    key,
    source: 'ofl',
    manufacturer,
    model,
    categories: [],
    modes: [{ name: 'Default', footprint: 1 }],
    ...extra,
  };
}

const INDEX: LibraryIndexEntry[] = [
  entry('ofl/chauvet-dj/rogue-r2-wash', 'Chauvet Professional', 'Rogue R2 Wash', {
    categories: ['Moving Head', 'Color Changer'],
  }),
  entry('ofl/chauvet-dj/rogue-r2-spot', 'Chauvet Professional', 'Rogue R2 Spot', {
    categories: ['Moving Head'],
  }),
  entry('ofl/chauvet-dj/rogue-r1-wash', 'Chauvet Professional', 'Rogue R1 Wash', {
    categories: ['Moving Head'],
  }),
  entry('ofl/chauvet-dj/slimpar-64', 'Chauvet DJ', 'SlimPAR 64', { categories: ['Color Changer'] }),
  entry('ofl/clay-paky/sharpy', 'Clay Paky', 'Sharpy', {
    categories: ['Moving Head'],
    rdm: { manufacturerId: 0x4350, modelId: 1 },
  }),
  entry('ofl/clay-paky/sharpy-plus', 'Clay Paky', 'Sharpy Plus', { categories: ['Moving Head'] }),
  entry('ofl/clay-paky/mini-sharpy', 'Clay Paky', 'Mini Sharpy', { categories: ['Moving Head'] }),
  entry('ofl/cameo/auro-spot', 'Cameo', 'AURO SPOT 300', {
    shortName: 'Auro Spot',
    categories: ['Moving Head'],
  }),
  entry('ofl/eclairage/spot', 'Éclairage Électrique', 'Spot Élégant', { categories: ['Other'] }),
  entry('ofl/generic/par-64', 'Generic', 'LED Par 64', { categories: ['Color Changer'] }),
  entry('ofl/generic/par-56', 'Generic', 'LED Par 56', {
    categories: ['Color Changer'],
    rdm: { manufacturerId: 0x7ff0, modelId: 56 },
  }),
  entry('gdtf/clay-paky/sharpy', 'Clay Paky', 'Sharpy', {
    source: 'gdtf',
    categories: ['Moving Head'],
    rdm: { manufacturerId: 0x4350, modelId: 1 },
  }),
];

function library(index: LibraryIndexEntry[] = INDEX): FixtureLibrary {
  return new FixtureLibrary(index, () => Promise.reject(new Error('no loader')));
}

const keys = (list: LibraryIndexEntry[]): string[] => list.map((e) => e.key);

describe('normalizeForSearch', () => {
  it('lower-cases, strips diacritics and collapses punctuation', () => {
    expect(normalizeForSearch('  Éclairage-Électrique / ÅNGSTRÖM  ')).toBe(
      'eclairage electrique angstrom',
    );
  });
});

describe('FixtureLibrary.search', () => {
  const lib = library();

  it('finds "chauvet rogue r2" (manufacturer + model words, any order of detail)', () => {
    expect(keys(lib.search('chauvet rogue r2'))).toEqual([
      'ofl/chauvet-dj/rogue-r2-spot',
      'ofl/chauvet-dj/rogue-r2-wash',
    ]);
    expect(keys(lib.search('rogue r2 chauvet professional'))).toEqual([
      'ofl/chauvet-dj/rogue-r2-spot',
      'ofl/chauvet-dj/rogue-r2-wash',
    ]);
  });

  it('ranks exact model > prefix > token match', () => {
    const result = keys(lib.search('sharpy'));
    // exact model matches first (both sources), then the prefix match, then the token match
    expect(result.slice(0, 2).sort()).toEqual(['gdtf/clay-paky/sharpy', 'ofl/clay-paky/sharpy']);
    expect(result.slice(2)).toEqual(['ofl/clay-paky/sharpy-plus', 'ofl/clay-paky/mini-sharpy']);
  });

  it('is case and diacritics insensitive', () => {
    expect(keys(lib.search('ECLAIRAGE'))).toEqual(['ofl/eclairage/spot']);
    expect(keys(lib.search('spot elegant'))).toContain('ofl/eclairage/spot');
    expect(keys(lib.search('éclairage électrique'))).toEqual(['ofl/eclairage/spot']);
    expect(keys(lib.search('AuRo'))).toEqual(['ofl/cameo/auro-spot']);
  });

  it('matches the short name and ignores spacing in model names', () => {
    expect(keys(lib.search('auro spot'))).toEqual(['ofl/cameo/auro-spot']);
    // the better (word-aligned) match ranks before the compact-only match "SlimPAR 64"
    expect(keys(lib.search('par64'))).toEqual(['ofl/generic/par-64', 'ofl/chauvet-dj/slimpar-64']);
    expect(keys(lib.search('slimpar'))).toEqual(['ofl/chauvet-dj/slimpar-64']);
  });

  it('filters by manufacturer and category', () => {
    expect(keys(lib.search('', { manufacturer: 'clay paky', limit: 10 })).sort()).toEqual([
      'gdtf/clay-paky/sharpy',
      'ofl/clay-paky/mini-sharpy',
      'ofl/clay-paky/sharpy',
      'ofl/clay-paky/sharpy-plus',
    ]);
    expect(keys(lib.search('par', { category: 'color changer' }))).toEqual([
      'ofl/generic/par-56',
      'ofl/generic/par-64',
      'ofl/chauvet-dj/slimpar-64',
    ]);
    expect(keys(lib.search('par', { category: 'moving head' }))).toEqual([]);
    expect(lib.search('rogue', { manufacturer: 'Cameo' })).toEqual([]);
  });

  it('can restrict to the user library or the bundled data', () => {
    const mixed = library([
      ...INDEX,
      entry('user/acme/blinder', 'Acme', 'Mega Blinder', { source: 'user' }),
    ]);
    expect(keys(mixed.search('', { source: 'user' }))).toEqual(['user/acme/blinder']);
    expect(keys(mixed.search('blinder', { source: 'ofl' }))).toEqual([]);
    expect(mixed.search('', { source: 'ofl', limit: 100 })).toHaveLength(
      INDEX.filter((e) => e.source === 'ofl').length,
    );
  });

  it('honours the limit and returns everything sorted for an empty query', () => {
    expect(lib.search('rogue', { limit: 1 })).toHaveLength(1);
    expect(lib.search('')).toHaveLength(INDEX.length);
    expect(lib.search('', { limit: 3 })).toHaveLength(3);
    expect(lib.search('zzzz-nothing')).toEqual([]);
  });
});

describe('FixtureLibrary.listManufacturers', () => {
  it('counts fixtures per manufacturer, sorted by name', () => {
    expect(library().listManufacturers()).toEqual([
      { name: 'Cameo', count: 1 },
      { name: 'Chauvet DJ', count: 1 },
      { name: 'Chauvet Professional', count: 3 },
      { name: 'Clay Paky', count: 4 },
      { name: 'Éclairage Électrique', count: 1 },
      { name: 'Generic', count: 2 },
    ]);
  });
});

describe('FixtureLibrary.matchRdm', () => {
  const lib = library();

  it('matches manufacturer and model ids', () => {
    expect(keys(lib.matchRdm(0x4350, 1))).toEqual([
      'ofl/clay-paky/sharpy',
      'gdtf/clay-paky/sharpy',
    ]);
    expect(keys(lib.matchRdm(0x7ff0, 56))).toEqual(['ofl/generic/par-56']);
  });

  it('does not match on one id alone', () => {
    expect(lib.matchRdm(0x4350, 2)).toEqual([]);
    expect(lib.matchRdm(0x7ff0, 1)).toEqual([]);
    expect(lib.matchRdm(1, 1)).toEqual([]);
  });
});

describe('FixtureLibrary.get', () => {
  const profile = loadOfl('chauvet-dj', 'slim-par-64-rgba').profile;
  const rawEntry = libraryEntryFor(
    'ofl/chauvet-dj/slim-par-64-rgba',
    profile,
    ['Color Changer'],
    'p.json',
  );

  it('derives index entries from profiles', () => {
    expect(rawEntry).toMatchObject({
      key: 'ofl/chauvet-dj/slim-par-64-rgba',
      source: 'ofl',
      manufacturer: 'Chauvet DJ',
      model: 'SlimPAR 64 RGBA',
      categories: ['Color Changer'],
      modes: [
        { name: '4-channel', footprint: 4 },
        { name: '8-channel', footprint: 8 },
      ],
      file: 'p.json',
    });
    expect(rawEntry.rdm).toBeUndefined();
  });

  it('loads lazily, validates and caches', async () => {
    let calls = 0;
    const lib = new FixtureLibrary([rawEntry], () => {
      calls++;
      return Promise.resolve(JSON.parse(JSON.stringify(profile)) as unknown);
    });
    expect(calls).toBe(0);
    const a = await lib.get(rawEntry.key);
    const b = await lib.get(rawEntry.key);
    expect(calls).toBe(1);
    expect(a).toBe(b);
    expect(a.model).toBe('SlimPAR 64 RGBA');
  });

  it('rejects unknown keys and invalid profiles, without caching failures', async () => {
    let fail = true;
    const lib = new FixtureLibrary([rawEntry], () =>
      fail ? Promise.resolve({ not: 'a profile' }) : Promise.resolve(profile as unknown),
    );
    await expect(lib.get('nope')).rejects.toBeInstanceOf(ImportError);
    await expect(lib.get(rawEntry.key)).rejects.toThrow(/invalid/);
    fail = false;
    await expect(lib.get(rawEntry.key)).resolves.toMatchObject({ model: 'SlimPAR 64 RGBA' });
  });

  it('createBundleLoader reads each bundle file once', async () => {
    const reads: string[] = [];
    const bundle = {
      format: 'beacon-fixture-bundle',
      version: 1,
      profiles: { [rawEntry.key]: profile },
    };
    const loader = createBundleLoader((path) => {
      reads.push(path);
      return Promise.resolve(bundle);
    });
    const lib = new FixtureLibrary([rawEntry, { ...rawEntry, key: 'ofl/missing' }], loader);
    await lib.get(rawEntry.key);
    await expect(lib.get('ofl/missing')).rejects.toThrow(/missing from/);
    expect(reads).toEqual(['p.json']);
  });

  it('createFetchLoader fetches bundles relative to the base URL', async () => {
    const urls: string[] = [];
    const loader = createFetchLoader('https://example.test/lib', (url) => {
      urls.push(url);
      return Promise.resolve({
        ok: url.endsWith('p.json'),
        status: url.endsWith('p.json') ? 200 : 404,
        json: () =>
          Promise.resolve({
            format: 'beacon-fixture-bundle',
            version: 1,
            profiles: { [rawEntry.key]: profile },
          }),
      });
    });
    const lib = new FixtureLibrary(
      [rawEntry, { ...rawEntry, key: 'x', file: 'gone.json' }],
      loader,
    );
    await expect(lib.get(rawEntry.key)).resolves.toMatchObject({ manufacturer: 'Chauvet DJ' });
    await expect(lib.get('x')).rejects.toThrow(/HTTP 404/);
    expect(urls).toEqual(['https://example.test/lib/p.json', 'https://example.test/lib/gone.json']);
  });
});
