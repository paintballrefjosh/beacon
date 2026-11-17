/**
 * Download the pinned Open Fixture Library snapshot, convert every fixture to Beacon profiles and
 * write `packages/fixtures/library/ofl/` (a git-ignored build artifact).
 *
 *   pnpm --filter @beacon/fixtures library:update-ofl [--ref <commit-or-tag>] [--zip <file>]
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { OFL_PINNED_REF } from '../src/library/ofl-bundle.js';
import { updateOflLibrary } from '../src/node/update-ofl.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const outDir = fileURLToPath(new URL('../library/ofl', import.meta.url));
const ref = arg('--ref') ?? OFL_PINNED_REF;
const zipPath = arg('--zip');

console.log(`Open Fixture Library @ ${ref}`);
const zip = zipPath ? new Uint8Array(await readFile(zipPath)) : undefined;
const result = await updateOflLibrary({ outDir, ref, ...(zip ? { zip } : {}) });
const { counts, successRate } = result.report;
console.log(
  `converted ${counts.converted}/${counts.converted + counts.failed} fixtures ` +
    `(${(successRate * 100).toFixed(2)}%), ${counts.redirects} redirects skipped, ` +
    `${counts.warnings} warnings in ${counts.withWarnings} fixtures, ${counts.manufacturers} manufacturers`,
);
for (const f of result.report.failures) console.log(`FAILED ${f.key}: ${f.reason}`);
console.log(`written to ${outDir}`);
if (result.report.failures.length > 0) process.exitCode = 1;
