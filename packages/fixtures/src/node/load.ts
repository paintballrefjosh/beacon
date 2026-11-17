import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { FixtureLibrary, createBundleLoader } from '../library/library.js';
import { libraryIndexFileSchema } from '../library/types.js';
import { formatIssues } from '../native.js';
import { ImportError } from '../types.js';

/**
 * Load a library directory (`index.json` plus `profiles/<manufacturer>.json` bundles, as written
 * by `library:update-ofl`). Only the index is read now; profiles load lazily on `get`.
 */
export async function loadLibraryFromDir(dir: string): Promise<FixtureLibrary> {
  const root = resolve(dir);
  let raw: string;
  try {
    raw = await readFile(join(root, 'index.json'), 'utf8');
  } catch {
    throw new ImportError(`no library index found in "${dir}"`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ImportError(`"${dir}/index.json" is not valid JSON`);
  }
  const parsed = libraryIndexFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new ImportError(`invalid library index: ${formatIssues(parsed.error)}`);
  }
  const loader = createBundleLoader(async (path) => {
    const full = resolve(root, path);
    if (!full.startsWith(root + sep)) throw new ImportError(`path "${path}" escapes the library`);
    return JSON.parse(await readFile(full, 'utf8')) as unknown;
  });
  return new FixtureLibrary(parsed.data.entries, loader);
}
