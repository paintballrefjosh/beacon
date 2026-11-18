import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_NETWORK_HOST, DEFAULT_NETWORK_PORT } from '@beacon/core';

/** Default bind address: loopback only (SPEC §9.1, §14). LAN access is an explicit Admin setting. */
export const DEFAULT_HOST = DEFAULT_NETWORK_HOST;
/** Default HTTP port. 8080 is easy to remember and rarely taken on a lighting desk. */
export const DEFAULT_PORT = DEFAULT_NETWORK_PORT;

export interface DataDirEnv {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  home: string;
}

/**
 * The per-OS default data directory (SPEC §13):
 * - Windows: `%APPDATA%\Beacon`
 * - macOS: `~/Library/Application Support/Beacon`
 * - Linux/other: `$XDG_DATA_HOME/beacon` or `~/.local/share/beacon`
 */
export function defaultDataDir(
  info: DataDirEnv = { platform: process.platform, env: process.env, home: homedir() },
): string {
  const { platform, env, home } = info;
  if (platform === 'win32') {
    const appData = env['APPDATA'];
    return join(
      appData && appData.length > 0 ? appData : join(home, 'AppData', 'Roaming'),
      'Beacon',
    );
  }
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'Beacon');
  const xdg = env['XDG_DATA_HOME'];
  return join(xdg && xdg.length > 0 ? xdg : join(home, '.local', 'share'), 'beacon');
}

export interface EnvConfig {
  dataDir: string;
  host: string | undefined;
  port: number | undefined;
  logLevel: string;
}

function parsePort(raw: string, source: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${raw}" (${source})`);
  }
  return port;
}

/**
 * Read configuration from the environment. `host`/`port` stay `undefined` when unset so the
 * server can fall back to the persisted `network.*` settings before using the defaults.
 */
export function configFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  overrides: {
    dataDir?: string | undefined;
    host?: string | undefined;
    port?: string | undefined;
  } = {},
): EnvConfig {
  const dataDir = overrides.dataDir ?? env['BEACON_DATA_DIR'] ?? defaultDataDir();
  const host = overrides.host ?? env['BEACON_HOST'];
  const rawPort = overrides.port ?? env['BEACON_PORT'];
  return {
    dataDir,
    host: host && host.length > 0 ? host : undefined,
    port: rawPort && rawPort.length > 0 ? parsePort(rawPort, 'BEACON_PORT') : undefined,
    logLevel: env['BEACON_LOG_LEVEL'] ?? 'info',
  };
}
