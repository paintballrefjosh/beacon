import { readFileSync } from 'node:fs';

/**
 * The Beacon version, read from the package.json next to the compiled code (`dist/../package.json`
 * or `src/../package.json`). A packaged install rewrites that file with the release version.
 */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' && version.length > 0 ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const SERVER_VERSION = readVersion();
