import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importOfl } from '../src/index.js';
import type { ImportResult } from '../src/index.js';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export function readText(...path: string[]): string {
  return readFileSync(join(FIXTURES, ...path), 'utf8');
}

export function readBytes(...path: string[]): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, ...path)));
}

interface ManufacturerFile {
  [key: string]: { name?: string; rdmId?: number } | string | undefined;
}

/** Import a committed OFL fixture (`test/fixtures/ofl/<manufacturer>/<fixture>.json`). */
export function loadOfl(manufacturerKey: string, fixtureKey: string): ImportResult {
  const manufacturers = JSON.parse(readText('ofl', 'manufacturers.json')) as ManufacturerFile;
  const entry = manufacturers[manufacturerKey];
  const info = typeof entry === 'object' ? entry : undefined;
  return importOfl(JSON.parse(readText('ofl', manufacturerKey, `${fixtureKey}.json`)) as unknown, {
    manufacturerKey,
    fixtureKey,
    ...(info?.name ? { manufacturerName: info.name } : {}),
    ...(info?.rdmId !== undefined ? { manufacturerRdmId: info.rdmId } : {}),
    idSeed: `${manufacturerKey}/${fixtureKey}`,
  });
}
