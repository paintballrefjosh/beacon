import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BeaconError } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import {
  FixtureLibrary,
  ImportError,
  exportNative,
  importNative,
  libraryEntryFor,
  matchRdmDevice,
} from '@beacon/fixtures';
import type {
  LibraryIndexEntry,
  ManufacturerInfo,
  RdmDeviceDescriptor,
  RdmProfileMatch,
  SearchOptions,
} from '@beacon/fixtures';
import { loadLibraryFromDir } from '@beacon/fixtures/node';

/**
 * Where the bundled library lives in a development checkout (`packages/fixtures/library`),
 * relative to this file. It works from `src/` and from the compiled `dist/` alike. A packaged
 * install sets `BEACON_LIBRARY_DIR` (or the `libraryDir` server option) to wherever the installer
 * put the library; the directory holds one sub-directory per source, today `ofl/`.
 */
const DEV_LIBRARY_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/fixtures/library',
);

const DISABLED = new Set(['off', 'false', '0', 'none']);

/** Hint shown to users when the bundled library is not on disk. */
export const LIBRARY_HINT =
  'The bundled fixture library (Open Fixture Library) is not installed. ' +
  'Run `pnpm --filter @beacon/fixtures library:update-ofl`, or set BEACON_LIBRARY_DIR. ' +
  'You can still import fixture files and use your own library.';

/** Resolve the library directory, or `null` when none is configured or present. */
export function resolveLibraryDir(
  option?: string | false,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (option === false) return null;
  const fromEnv = env['BEACON_LIBRARY_DIR']?.trim();
  if (option === undefined && fromEnv && DISABLED.has(fromEnv.toLowerCase())) return null;
  return resolve(option ?? (fromEnv || DEV_LIBRARY_DIR));
}

/** `acme lighting` style slug used in user-library keys and file names. */
export function slug(text: string): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s || 'x';
}

const USER_KEY = /^user\/([a-z0-9-]+)\/([a-z0-9-]+)$/;

/** The key a profile gets in the user library. */
export function userKeyFor(profile: Pick<FixtureProfile, 'manufacturer' | 'model'>): string {
  return `user/${slug(profile.manufacturer)}/${slug(profile.model)}`;
}

export interface LibraryStatus {
  /** Whether the bundled (Open Fixture Library) data is installed. */
  available: boolean;
  hint?: string;
  counts: { ofl: number; user: number; total: number };
  manufacturers: number;
}

export interface LibraryLicense {
  name: string;
  attribution: string;
  url: string;
}

export interface LibraryFixture {
  key: string;
  source: LibraryIndexEntry['source'];
  profile: FixtureProfile;
  license?: LibraryLicense;
}

interface Snapshot {
  library: FixtureLibrary;
  oflCount: number;
  userCount: number;
  oflAvailable: boolean;
}

/**
 * The fixture library the API serves (SPEC §7): the bundled OFL snapshot (loaded lazily from
 * disk) plus the user library in `<dataDir>/library/user/`, which survives venues and shows.
 */
export class LibraryService {
  private readonly libraryDir: string | null;
  private readonly userDir: string;
  private readonly extra: Map<string, FixtureProfile>;
  private ofl: Promise<FixtureLibrary | null> | undefined;
  private snapshot: Promise<Snapshot> | undefined;

  constructor(options: {
    dataDir: string;
    libraryDir?: string | false;
    /** Built-in profiles offered under the keys `sim/<model>` (the RDM simulator's fixtures). */
    extraProfiles?: readonly { key: string; profile: FixtureProfile }[];
  }) {
    this.libraryDir = resolveLibraryDir(options.libraryDir);
    this.userDir = join(options.dataDir, 'library', 'user');
    this.extra = new Map((options.extraProfiles ?? []).map((e) => [e.key, e.profile]));
  }

  private loadOfl(): Promise<FixtureLibrary | null> {
    this.ofl ??= (async () => {
      if (!this.libraryDir) return null;
      const candidates = [join(this.libraryDir, 'ofl'), this.libraryDir];
      for (const dir of candidates) {
        if (!existsSync(join(dir, 'index.json'))) continue;
        try {
          return await loadLibraryFromDir(dir);
        } catch {
          return null;
        }
      }
      return null;
    })();
    return this.ofl;
  }

  private async userEntries(): Promise<Map<string, LibraryIndexEntry & { file: string }>> {
    const out = new Map<string, LibraryIndexEntry & { file: string }>();
    let names: string[];
    try {
      names = await readdir(this.userDir);
    } catch {
      return out;
    }
    for (const name of names.sort()) {
      const m = /^([a-z0-9-]+)__([a-z0-9-]+)\.json$/.exec(name);
      if (!m) continue;
      try {
        const profile = importNative(await readFile(join(this.userDir, name), 'utf8'));
        const key = `user/${m[1]}/${m[2]}`;
        const entry = libraryEntryFor(key, profile, [], name);
        out.set(key, { ...entry, source: 'user', file: name });
      } catch {
        // an unreadable file is skipped, never fatal
      }
    }
    return out;
  }

  private build(): Promise<Snapshot> {
    this.snapshot ??= (async () => {
      const ofl = await this.loadOfl();
      const user = await this.userEntries();
      const loader = async (entry: LibraryIndexEntry): Promise<unknown> => {
        const builtIn = this.extra.get(entry.key);
        if (builtIn) return builtIn;
        if (entry.key.startsWith('user/')) {
          const parsed = USER_KEY.exec(entry.key);
          if (!parsed) throw new ImportError(`unknown library key "${entry.key}"`);
          const text = await readFile(
            join(this.userDir, `${parsed[1]}__${parsed[2]}.json`),
            'utf8',
          );
          return importNative(text);
        }
        if (!ofl) throw new ImportError(`unknown library key "${entry.key}"`);
        return ofl.get(entry.key);
      };
      const builtIn = [...this.extra].map(([key, profile]) => ({
        ...libraryEntryFor(
          key,
          profile,
          [],
          undefined,
          profile.modes.map((_, i) => i + 1),
        ),
      }));
      const entries = [...builtIn, ...user.values(), ...(ofl?.entries() ?? [])];
      return {
        library: new FixtureLibrary(entries, loader),
        oflCount: ofl?.size ?? 0,
        userCount: user.size,
        oflAvailable: ofl !== null,
      };
    })();
    return this.snapshot;
  }

  private invalidate(): void {
    this.snapshot = undefined;
  }

  async status(): Promise<LibraryStatus> {
    const s = await this.build();
    return {
      available: s.oflAvailable,
      ...(s.oflAvailable ? {} : { hint: LIBRARY_HINT }),
      counts: { ofl: s.oflCount, user: s.userCount, total: s.oflCount + s.userCount },
      manufacturers: s.library.listManufacturers().length,
    };
  }

  async search(query: string, options: SearchOptions): Promise<LibraryIndexEntry[]> {
    return (await this.build()).library.search(query, options);
  }

  /**
   * Auto-match discovered RDM devices (SPEC §8.3): profiles already in the venue that name the
   * device's RDM ids come first, then the library (RDM ids, then a text search of the labels).
   * A venue match has the key `venue/<profile id>`.
   */
  async matchRdm(
    devices: readonly RdmDeviceDescriptor[],
    venueProfiles: readonly FixtureProfile[],
  ): Promise<(RdmProfileMatch | null)[]> {
    const { library } = await this.build();
    const venue = new FixtureLibrary(
      venueProfiles.map((p) => libraryEntryFor(`venue/${p.id}`, p, [])),
      () => Promise.reject(new ImportError('venue profiles are not loaded through the library')),
    );
    return devices.map((device) => {
      const inVenue = matchRdmDevice(device, venue).filter((m) => m.matchedBy === 'rdm-id');
      return inVenue[0] ?? matchRdmDevice(device, library)[0] ?? null;
    });
  }

  async manufacturers(): Promise<ManufacturerInfo[]> {
    return (await this.build()).library.listManufacturers();
  }

  async get(key: string): Promise<LibraryFixture> {
    const { library } = await this.build();
    const entry = library.getEntry(key);
    if (!entry) throw BeaconError.notFound('Fixture not found in the library', { key });
    let profile: FixtureProfile;
    try {
      profile = await library.get(key);
    } catch (error) {
      if (error instanceof ImportError) throw BeaconError.notFound(error.message, { key });
      throw error;
    }
    const result: LibraryFixture = { key, source: entry.source, profile };
    if (entry.source === 'ofl') {
      result.license = {
        name: 'MIT',
        attribution: 'Open Fixture Library contributors',
        url: 'https://github.com/OpenLightingProject/open-fixture-library',
      };
    }
    return result;
  }

  /** Save (or replace) a profile in the user library. */
  async saveUser(
    profile: FixtureProfile,
  ): Promise<{ key: string; created: boolean; entry: LibraryIndexEntry }> {
    const key = userKeyFor(profile);
    const parsed = USER_KEY.exec(key);
    if (!parsed) throw BeaconError.validation('Cannot derive a library key for this profile');
    const file = join(this.userDir, `${parsed[1]}__${parsed[2]}.json`);
    const created = !existsSync(file);
    await mkdir(this.userDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, `${exportNative(profile)}\n`);
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
    this.invalidate();
    return { key, created, entry: { ...libraryEntryFor(key, profile, []), source: 'user' } };
  }

  async deleteUser(key: string): Promise<void> {
    const parsed = USER_KEY.exec(key);
    if (!parsed) throw BeaconError.validation('Only fixtures in your own library can be removed');
    const file = join(this.userDir, `${parsed[1]}__${parsed[2]}.json`);
    if (!existsSync(file)) throw BeaconError.notFound('Fixture not found in your library', { key });
    await rm(file);
    this.invalidate();
  }
}
