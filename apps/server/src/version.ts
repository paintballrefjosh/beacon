import { readFileSync } from 'node:fs';

/**
 * The Beacon version, read from the package.json next to the compiled code (`dist/../package.json`
 * or `src/../package.json`). A packaged install rewrites that file with the release version.
 */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' && version.length > 0 ? version : '0.0';
  } catch {
    return '0.0';
  }
}

/**
 * The version as Beacon shows it: two numbers, major.minor. package.json holds major.minor.0
 * because npm needs three numbers; the ".0" is dropped (a non-zero third number is kept).
 */
export function displayVersion(version: string): string {
  return version.replace(/^(\d+\.\d+)\.0(?=$|-)/, '$1');
}

/** The version the server reports (health, About, OpenAPI, MCP): major.minor. */
export const SERVER_VERSION = displayVersion(readVersion());
