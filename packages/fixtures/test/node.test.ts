import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImportError, OFL_PINNED_REF, convertOflArchive, oflArchiveUrl } from '../src/index.js';
import { loadLibraryFromDir, writeOflLibrary } from '../src/node/index.js';
import { FIXTURES, readText } from './helpers.js';

const ROOT = 'open-fixture-library-abc123';

/** A tiny OFL repository archive built from the committed sample fixtures. */
function tinyArchive(extra: Record<string, string> = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    [`${ROOT}/LICENSE`]: strToU8('MIT License\n\nCopyright (c) 2017 Test\n'),
    [`${ROOT}/fixtures/manufacturers.json`]: strToU8(readText('ofl', 'manufacturers.json')),
    [`${ROOT}/fixtures/chauvet-dj/slim-par-64-rgba.json`]: strToU8(
      readText('ofl', 'chauvet-dj', 'slim-par-64-rgba.json'),
    ),
    [`${ROOT}/fixtures/chauvet-dj/intimidator-spot-110.json`]: strToU8(
      readText('ofl', 'chauvet-dj', 'intimidator-spot-110.json'),
    ),
    [`${ROOT}/fixtures/starway/stickolor-1210uhd.json`]: strToU8(
      readText('ofl', 'starway', 'stickolor-1210uhd.json'),
    ),
    [`${ROOT}/fixtures/american-dj/old-name.json`]: strToU8(
      JSON.stringify({ redirectTo: 'american-dj/dotz-par', reason: 'FixtureRenamed' }),
    ),
    // not fixtures: must be ignored
    [`${ROOT}/tests/fixtures/ignored.json`]: strToU8('{}'),
    [`${ROOT}/package.json`]: strToU8('{}'),
  };
  for (const [path, text] of Object.entries(extra)) files[`${ROOT}/${path}`] = strToU8(text);
  return zipSync(files);
}

describe('convertOflArchive', () => {
  const now = new Date('2026-01-02T03:04:05Z');

  it('converts every fixture into an index, bundles, a report and a notice', () => {
    const result = convertOflArchive(tinyArchive(), 'abc123', now);
    expect(result.index).toMatchObject({
      format: 'beacon-fixture-index',
      version: 1,
      source: 'ofl',
      upstream: { ref: 'abc123' },
    });
    expect(result.index.entries.map((e) => e.key)).toEqual([
      'ofl/chauvet-dj/intimidator-spot-110',
      'ofl/chauvet-dj/slim-par-64-rgba',
      'ofl/starway/stickolor-1210uhd',
    ]);
    const stick = result.index.entries[2];
    expect(stick).toMatchObject({
      manufacturer: 'Starway',
      model: 'SticKolor 1210UHD',
      file: 'profiles/starway.json',
      rdm: { manufacturerId: 2537, modelId: 21 },
    });
    expect(stick?.categories.length).toBeGreaterThan(0);
    expect([...result.bundles.keys()].sort()).toEqual([
      'profiles/chauvet-dj.json',
      'profiles/starway.json',
    ]);
    expect(Object.keys(result.bundles.get('profiles/chauvet-dj.json')?.profiles ?? {})).toEqual([
      'ofl/chauvet-dj/intimidator-spot-110',
      'ofl/chauvet-dj/slim-par-64-rgba',
    ]);
    expect(result.report).toMatchObject({
      generatedAt: '2026-01-02T03:04:05.000Z',
      successRate: 1,
      counts: { fixtureFiles: 4, redirects: 1, converted: 3, failed: 0, manufacturers: 2 },
    });
    expect(result.report.counts.warnings).toBeGreaterThan(0);
    expect(result.notice).toContain('abc123');
    expect(result.notice).toContain('MIT License');
  });

  it('is deterministic (stable ids)', () => {
    const a = convertOflArchive(tinyArchive(), 'abc123', now);
    const b = convertOflArchive(tinyArchive(), 'abc123', now);
    expect(JSON.stringify([...a.bundles])).toBe(JSON.stringify([...b.bundles]));
  });

  it('records fixtures that fail to convert instead of aborting', () => {
    const result = convertOflArchive(
      tinyArchive({
        'fixtures/broken/bad.json': '{"name": "No channels"}',
        'fixtures/broken/garbage.json': 'not json',
      }),
      'abc123',
      now,
    );
    expect(result.report.counts).toMatchObject({ converted: 3, failed: 2 });
    expect(result.report.successRate).toBeCloseTo(3 / 5, 10);
    expect(result.report.failures.map((f) => f.key)).toEqual([
      'ofl/broken/bad',
      'ofl/broken/garbage',
    ]);
  });

  it('pins an OFL commit', () => {
    expect(OFL_PINNED_REF).toMatch(/^[0-9a-f]{40}$/);
    expect(oflArchiveUrl(OFL_PINNED_REF)).toBe(
      `https://github.com/OpenLightingProject/open-fixture-library/archive/${OFL_PINNED_REF}.zip`,
    );
  });
});

describe('loadLibraryFromDir and writeOflLibrary', () => {
  let dir = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'beacon-fixtures-'));
    await writeOflLibrary(convertOflArchive(tinyArchive(), 'abc123', new Date(0)), dir);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes index, per-manufacturer bundles, report and NOTICE', async () => {
    expect((await readdir(dir)).sort()).toEqual([
      'NOTICE',
      'index.json',
      'profiles',
      'report.json',
    ]);
    expect((await readdir(join(dir, 'profiles'))).sort()).toEqual([
      'chauvet-dj.json',
      'starway.json',
    ]);
    expect(await readFile(join(dir, 'NOTICE'), 'utf8')).toContain('MIT License');
  });

  it('loads the index eagerly and profiles lazily', async () => {
    const lib = await loadLibraryFromDir(dir);
    expect(lib.size).toBe(3);
    expect(lib.search('chauvet slimpar rgba').map((e) => e.key)).toEqual([
      'ofl/chauvet-dj/slim-par-64-rgba',
    ]);
    expect(lib.listManufacturers()).toEqual([
      { name: 'Chauvet DJ', count: 2 },
      { name: 'Starway', count: 1 },
    ]);
    expect(lib.matchRdm(2537, 21).map((e) => e.key)).toEqual(['ofl/starway/stickolor-1210uhd']);
    const profile = await lib.get('ofl/chauvet-dj/intimidator-spot-110');
    expect(profile.model).toBe('Intimidator Spot 110');
    expect(profile.modes.find((m) => m.name === '12-channel')?.footprint).toBe(12);
  });

  it('rejects directories that are not libraries', async () => {
    await expect(loadLibraryFromDir(join(dir, 'does-not-exist'))).rejects.toThrow(
      /no library index/,
    );
    const bad = join(dir, 'bad');
    await mkdir(bad);
    await writeFile(join(bad, 'index.json'), '{"format":"nope"}');
    await expect(loadLibraryFromDir(bad)).rejects.toThrow(/invalid library index/);
    await writeFile(join(bad, 'index.json'), 'not json');
    await expect(loadLibraryFromDir(bad)).rejects.toThrow(ImportError);
  });

  it('refuses bundle paths that escape the library directory', async () => {
    const evil = join(dir, 'evil');
    await mkdir(evil);
    await writeFile(
      join(evil, 'index.json'),
      JSON.stringify({
        format: 'beacon-fixture-index',
        version: 1,
        source: 'ofl',
        entries: [
          {
            key: 'ofl/x/y',
            source: 'ofl',
            manufacturer: 'X',
            model: 'Y',
            categories: [],
            modes: [{ name: 'm', footprint: 1 }],
            file: '../index.json',
          },
        ],
      }),
    );
    const lib = await loadLibraryFromDir(evil);
    await expect(lib.get('ofl/x/y')).rejects.toThrow(/escapes the library/);
  });
});

describe('browser safety of the main entry point', () => {
  it('does not import node: modules outside src/node', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const src = join(FIXTURES, '..', '..', 'src');
    const offenders: string[] = [];
    const walk = (d: string): void => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) {
          if (name !== 'node') walk(p);
        } else if (
          /\.ts$/.test(name) &&
          /from\s+['"](node:|fs|path|os)\b/.test(readFileSync(p, 'utf8'))
        ) {
          offenders.push(p);
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});
