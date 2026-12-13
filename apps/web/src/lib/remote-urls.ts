import type { NetworkInterface } from '@beacon/client';
import { REMOTE_PATH } from '../remote/remote-model.js';

/** Where this page was loaded from (`window.location` as plain data). */
export interface PageLocation {
  protocol: string;
  hostname: string;
  /** Empty for the scheme's default port. */
  port: string;
}

/** Hosts that only this computer can reach. */
export function isLoopbackHost(host: string): boolean {
  const name = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return name === 'localhost' || name === '::1' || /^127\./.test(name);
}

/**
 * Is LAN access on? The Admin's `network.host` decides: loopback means only this computer,
 * anything else (0.0.0.0, a LAN address) is reachable. `null` when the setting is not known
 * (a user without `system.settings`).
 */
export function lanAccessOn(networkHost: string | null): boolean | null {
  if (networkHost === null) return null;
  return !isLoopbackHost(networkHost);
}

const hostPart = (address: string): string => (address.includes(':') ? `[${address}]` : address);

/** `http://192.168.1.20:8080/remote` for an address, in the scheme and port of this page. */
export function remoteUrl(page: PageLocation, host: string, path = REMOTE_PATH): string {
  const port = page.port === '' ? '' : `:${page.port}`;
  return `${page.protocol}//${hostPart(host)}${port}${path}`;
}

export interface RemoteAddresses {
  /** The address this browser uses. */
  current: string;
  /** Does the current address only work on this computer? */
  currentIsLoopback: boolean;
  /** One per LAN interface, in interface order. */
  lan: { name: string; url: string }[];
}

/** The remote's URLs: this page's own and one per non-loopback IPv4 interface. */
export function remoteAddresses(
  page: PageLocation,
  interfaces: readonly NetworkInterface[] | undefined,
  /** HTTPS is on: other devices have to use it, even when this page was loaded over HTTP. */
  https = false,
): RemoteAddresses {
  const network = https ? { ...page, protocol: 'https:' } : page;
  const seen = new Set<string>();
  const lan: RemoteAddresses['lan'] = [];
  for (const nic of interfaces ?? []) {
    if (nic.internal || isLoopbackHost(nic.address) || seen.has(nic.address)) continue;
    seen.add(nic.address);
    lan.push({ name: nic.name, url: remoteUrl(network, nic.address) });
  }
  return {
    current: remoteUrl(page, page.hostname),
    currentIsLoopback: isLoopbackHost(page.hostname),
    lan,
  };
}
