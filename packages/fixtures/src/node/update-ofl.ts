import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { OFL_PINNED_REF, convertOflArchive, oflArchiveUrl } from '../library/ofl-bundle.js';
import type { OflConversionResult } from '../library/ofl-bundle.js';

export interface UpdateOflOptions {
  /** Output directory, e.g. `packages/fixtures/library/ofl`. Replaced entirely. */
  outDir: string;
  /** Upstream commit or tag (default: the pinned commit). */
  ref?: string;
  /** Use this archive instead of downloading (tests, offline use). */
  zip?: Uint8Array;
}

/** Write a converted OFL library to disk (index.json, profiles/*.json, report.json, NOTICE). */
export async function writeOflLibrary(result: OflConversionResult, outDir: string): Promise<void> {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(join(outDir, 'profiles'), { recursive: true });
  const write = async (rel: string, content: string): Promise<void> => {
    const path = join(outDir, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  };
  await write('index.json', `${JSON.stringify(result.index)}\n`);
  for (const [file, bundle] of result.bundles) await write(file, `${JSON.stringify(bundle)}\n`);
  await write('report.json', `${JSON.stringify(result.report, null, 2)}\n`);
  await write('NOTICE', result.notice);
}

/** Download the pinned OFL archive, convert every fixture and write the library. */
export async function updateOflLibrary(options: UpdateOflOptions): Promise<OflConversionResult> {
  const ref = options.ref ?? OFL_PINNED_REF;
  let zip = options.zip;
  if (!zip) {
    const res = await fetch(oflArchiveUrl(ref));
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${oflArchiveUrl(ref)}`);
    zip = new Uint8Array(await res.arrayBuffer());
  }
  const result = convertOflArchive(zip, ref);
  await writeOflLibrary(result, options.outDir);
  return result;
}
