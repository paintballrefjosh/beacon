import type { SomeCompanionConfigField } from '@companion-module/base';

/** Connection settings stored by Companion (the token lives in `BeaconSecrets`). */
export type BeaconConfig = {
  host: string;
  port: number;
  tls: boolean;
  /** Accept a self-signed certificate (Beacon's built-in TLS option generates one). */
  allowSelfSigned: boolean;
};

/** Stored by Companion as a secret: never shown again after saving. */
export type BeaconSecrets = {
  token: string;
};

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8080;
export const TOKEN_PREFIX = 'bcn_';

export function getConfigFields(): SomeCompanionConfigField[] {
  return [
    {
      id: 'intro',
      type: 'static-text',
      label: 'About',
      width: 12,
      value:
        'Connects to a Beacon server over its REST and WebSocket API. Create an API token in ' +
        'Beacon (Admin > API tokens) with the Operator role, then paste it below. Beacon must ' +
        'listen on the network when it runs on another machine.',
    },
    {
      id: 'host',
      type: 'textinput',
      label: 'Beacon host',
      tooltip: 'IP address or host name of the machine running Beacon',
      default: DEFAULT_HOST,
      width: 6,
    },
    {
      id: 'port',
      type: 'number',
      label: 'Port',
      default: DEFAULT_PORT,
      min: 1,
      max: 65535,
      asInteger: true,
      width: 3,
    },
    {
      id: 'tls',
      type: 'checkbox',
      label: 'Use TLS (https)',
      default: false,
      width: 3,
    },
    {
      id: 'allowSelfSigned',
      type: 'checkbox',
      label: 'Accept self-signed certificate',
      tooltip:
        'Only for TLS with a self-signed certificate. Turns off certificate checking for this ' +
        "module's connection to Beacon (the module runs in its own process).",
      default: false,
      width: 6,
    },
    {
      id: 'token',
      type: 'secret-text',
      label: 'API token',
      tooltip: 'Starts with bcn_. Create it in Beacon under Admin > API tokens.',
      width: 12,
    },
  ];
}

export interface ConnectionOptions {
  /** `http(s)://host:port`, no trailing slash. */
  baseUrl: string;
  token: string;
  tls: boolean;
  allowSelfSigned: boolean;
  /** `host:port`, for messages. */
  display: string;
}

export type ConfigValidation =
  { ok: true; options: ConnectionOptions } | { ok: false; message: string };

const HOST_PATTERN = /^[A-Za-z0-9._-]+$/;

/** Normalise what a user may paste into the host field (`http://box:8080/`, `[::1]`, spaces). */
function normaliseHost(raw: string): string {
  let host = raw.trim();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  host = host.replace(/\/.*$/, '');
  return host;
}

export function validateConfig(
  config: Partial<BeaconConfig> | null | undefined,
  secrets: Partial<BeaconSecrets> | null | undefined,
): ConfigValidation {
  const rawHost = typeof config?.host === 'string' ? normaliseHost(config.host) : '';
  if (rawHost === '') return { ok: false, message: 'Enter the Beacon host (IP or name)' };
  const bracketed = /^\[([0-9a-fA-F:.]+)\]$/.exec(rawHost);
  // A bare IPv6 address has at least two colons ("10.0.0.5:9000" is a host with a port, not IPv6).
  const bareIpv6 =
    /^[0-9a-fA-F:.]+$/.test(rawHost) && (rawHost.match(/:/g)?.length ?? 0) >= 2 ? rawHost : null;
  const ipv6 = bracketed?.[1] ?? bareIpv6;
  let hostForUrl: string;
  let hostForDisplay: string;
  if (ipv6) {
    hostForUrl = `[${ipv6}]`;
    hostForDisplay = hostForUrl;
  } else {
    // `host:port` pasted into the host field is not accepted: the port has its own field.
    if (!HOST_PATTERN.test(rawHost)) {
      return { ok: false, message: `"${rawHost}" is not a valid host name or IP address` };
    }
    hostForUrl = rawHost;
    hostForDisplay = rawHost;
  }

  const port = config?.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: `Port must be between 1 and 65535 (got ${String(port)})` };
  }

  const token = typeof secrets?.token === 'string' ? secrets.token.trim() : '';
  if (token === '') {
    return { ok: false, message: 'Enter an API token (Beacon: Admin > API tokens)' };
  }
  if (!token.startsWith(TOKEN_PREFIX)) {
    return { ok: false, message: `API tokens start with "${TOKEN_PREFIX}": check the token` };
  }

  const tls = config?.tls === true;
  return {
    ok: true,
    options: {
      baseUrl: `${tls ? 'https' : 'http'}://${hostForUrl}:${String(port)}`,
      token,
      tls,
      allowSelfSigned: tls && config?.allowSelfSigned === true,
      display: `${hostForDisplay}:${String(port)}`,
    },
  };
}
