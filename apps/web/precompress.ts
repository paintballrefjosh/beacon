import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

const TEXT_FILE = /\.(js|css|html|svg|json|webmanifest)$/;
/** Below this the headers outweigh the savings. */
const MIN_BYTES = 1024;

/** Write `<file>.br` and `<file>.gz` next to every text file of `dir` worth compressing. */
export function precompressDir(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !TEXT_FILE.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const data = readFileSync(path);
    if (data.length < MIN_BYTES) continue;
    writeFileSync(
      `${path}.br`,
      brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_SIZE_HINT]: data.length } }),
    );
    writeFileSync(`${path}.gz`, gzipSync(data, { level: 9 }));
  }
}

/** The API documentation viewer, served with the app so `/api/docs` works without internet. */
function copyApiReference(outDir: string): void {
  const root = join(import.meta.dirname, 'node_modules', '@scalar', 'api-reference');
  const script = join(root, 'dist', 'browser', 'standalone.js');
  const packageFile = join(root, 'package.json');
  const { version } = JSON.parse(readFileSync(packageFile, 'utf8')) as { version: string };
  copyFileSync(script, join(outDir, 'assets', `api-reference-${version}.js`));
}

/**
 * Compress the built app once, at build time, so the server sends small files without spending
 * CPU on it during a show. `@beacon/server` picks them up (`static-web.ts`).
 */
export function precompress(): Plugin {
  let outDir = 'dist';
  return {
    name: 'beacon-precompress',
    apply: 'build',
    configResolved(config) {
      outDir = join(config.root, config.build.outDir);
    },
    closeBundle() {
      copyApiReference(outDir);
      precompressDir(outDir);
    },
  };
}
