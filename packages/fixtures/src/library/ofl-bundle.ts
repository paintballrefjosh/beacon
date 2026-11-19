import { unzipSync, strFromU8 } from 'fflate';
import type { FixtureProfile } from '@beacon/core';
import { importOfl } from '../importers/ofl.js';
import { isRecord } from '../util.js';
import { LIBRARY_BUNDLE_FORMAT, LIBRARY_INDEX_FORMAT } from './types.js';
import type { LibraryBundle, LibraryIndexEntry, LibraryIndexFile } from './types.js';

/** The OFL snapshot the bundled library is generated from. */
export const OFL_REPOSITORY = 'OpenLightingProject/open-fixture-library';
/** Pinned upstream commit (master at snapshot time). Update with `library:update-ofl --ref <sha>`. */
export const OFL_PINNED_REF = '2fc6128964335bcac14d6429eea5e1eb690db5d8';

export function oflArchiveUrl(ref: string): string {
  return `https://github.com/${OFL_REPOSITORY}/archive/${ref}.zip`;
}

export interface OflConversionFailure {
  key: string;
  reason: string;
}

export interface OflConversionReport {
  upstream: { repository: string; ref: string };
  generatedAt: string;
  counts: {
    fixtureFiles: number;
    redirects: number;
    converted: number;
    failed: number;
    withWarnings: number;
    warnings: number;
    manufacturers: number;
  };
  successRate: number;
  failures: OflConversionFailure[];
  /** Warning messages with quoted names and numbers masked, by frequency. */
  warningStats: { pattern: string; count: number }[];
}

export interface OflConversionResult {
  index: LibraryIndexFile;
  /** Bundle file path (relative to the library root) -> contents. */
  bundles: Map<string, LibraryBundle>;
  report: OflConversionReport;
  /** Upstream MIT licence text. */
  license: string;
  notice: string;
}

function maskWarning(message: string): string {
  return message.replace(/"[^"]*"/g, '"…"').replace(/\d+/g, 'N');
}

/** Convert an OFL repository archive (zip bytes) to a Beacon library. Pure; no filesystem. */
export function convertOflArchive(
  zip: Uint8Array,
  ref: string,
  now: Date = new Date(),
): OflConversionResult {
  const files = unzipSync(zip, {
    filter: (f) => /^[^/]+\/fixtures\/.+\.json$/.test(f.name) || /^[^/]+\/LICENSE$/.test(f.name),
  });

  let manufacturers: Record<string, unknown> = {};
  let license = '';
  const fixtureFiles: { manufacturer: string; fixture: string; data: Uint8Array }[] = [];
  for (const [path, data] of Object.entries(files)) {
    const rel = path.slice(path.indexOf('/') + 1);
    if (rel === 'LICENSE') license = strFromU8(data);
    else if (rel === 'fixtures/manufacturers.json') {
      const parsed: unknown = JSON.parse(strFromU8(data));
      if (isRecord(parsed)) manufacturers = parsed;
    } else {
      const m = /^fixtures\/([^/]+)\/([^/]+)\.json$/.exec(rel);
      if (m?.[1] && m[2]) fixtureFiles.push({ manufacturer: m[1], fixture: m[2], data });
    }
  }
  fixtureFiles.sort(
    (a, b) => a.manufacturer.localeCompare(b.manufacturer) || a.fixture.localeCompare(b.fixture),
  );

  const entries: LibraryIndexEntry[] = [];
  const bundles = new Map<string, LibraryBundle>();
  const failures: OflConversionFailure[] = [];
  const warningCounts = new Map<string, number>();
  let redirects = 0;
  let withWarnings = 0;
  let warnings = 0;
  const manufacturerKeys = new Set<string>();

  for (const f of fixtureFiles) {
    const key = `ofl/${f.manufacturer}/${f.fixture}`;
    try {
      const json: unknown = JSON.parse(strFromU8(f.data));
      if (isRecord(json) && typeof json.redirectTo === 'string') {
        redirects++;
        continue;
      }
      const info = manufacturers[f.manufacturer];
      const name = isRecord(info) && typeof info.name === 'string' ? info.name : f.manufacturer;
      const rdmId = isRecord(info) && typeof info.rdmId === 'number' ? info.rdmId : undefined;
      const result = importOfl(json, {
        manufacturerKey: f.manufacturer,
        fixtureKey: f.fixture,
        manufacturerName: name,
        idSeed: key,
        ...(rdmId !== undefined ? { manufacturerRdmId: rdmId } : {}),
      });
      const file = `profiles/${f.manufacturer}.json`;
      entries.push(
        libraryEntryFor(
          key,
          result.profile,
          result.categories ?? [],
          file,
          result.rdmPersonalities,
        ),
      );
      let bundle = bundles.get(file);
      if (!bundle) {
        bundle = { format: LIBRARY_BUNDLE_FORMAT, version: 1, profiles: {} };
        bundles.set(file, bundle);
      }
      bundle.profiles[key] = result.profile;
      manufacturerKeys.add(f.manufacturer);
      if (result.warnings.length > 0) withWarnings++;
      warnings += result.warnings.length;
      for (const w of result.warnings) {
        const p = maskWarning(w);
        warningCounts.set(p, (warningCounts.get(p) ?? 0) + 1);
      }
    } catch (e) {
      failures.push({ key, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  const converted = entries.length;
  const attempted = converted + failures.length;
  const report: OflConversionReport = {
    upstream: { repository: OFL_REPOSITORY, ref },
    generatedAt: now.toISOString(),
    counts: {
      fixtureFiles: fixtureFiles.length,
      redirects,
      converted,
      failed: failures.length,
      withWarnings,
      warnings,
      manufacturers: manufacturerKeys.size,
    },
    successRate: attempted === 0 ? 1 : converted / attempted,
    failures,
    warningStats: [...warningCounts.entries()]
      .map(([pattern, count]) => ({ pattern, count }))
      .sort((a, b) => b.count - a.count || a.pattern.localeCompare(b.pattern))
      .slice(0, 100),
  };

  const index: LibraryIndexFile = {
    format: LIBRARY_INDEX_FORMAT,
    version: 1,
    source: 'ofl',
    upstream: { repository: `https://github.com/${OFL_REPOSITORY}`, ref },
    entries,
  };

  const notice = [
    'Beacon fixture library: Open Fixture Library data',
    '',
    `The profiles in this directory were converted from the Open Fixture Library`,
    `(https://github.com/${OFL_REPOSITORY}), commit ${ref}.`,
    'The Open Fixture Library, including its fixture definitions, is published under the MIT',
    'License, reproduced below. Fixture definitions are the work of the OFL contributors.',
    '',
    license.trim(),
    '',
  ].join('\n');

  return { index, bundles, report, license, notice };
}

/** Build the index entry for a profile. */
export function libraryEntryFor(
  key: string,
  profile: FixtureProfile,
  categories: string[],
  file?: string,
  rdmPersonalities?: readonly (number | undefined)[],
): LibraryIndexEntry {
  const entry: LibraryIndexEntry = {
    key,
    source: profile.source,
    manufacturer: profile.manufacturer,
    model: profile.model,
    shortName: profile.shortName,
    categories,
    modes: profile.modes.map((m, i) => {
      const rdmPersonality = rdmPersonalities?.[i];
      return rdmPersonality === undefined
        ? { name: m.name, footprint: m.footprint }
        : { name: m.name, footprint: m.footprint, rdmPersonality };
    }),
  };
  if (profile.rdm) entry.rdm = profile.rdm;
  if (file) entry.file = file;
  return entry;
}
