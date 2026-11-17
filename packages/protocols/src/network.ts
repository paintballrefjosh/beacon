import { networkInterfaces } from 'node:os';

/** An IPv4 address on a local network interface, for the UI's interface picker. */
export interface Ipv4Interface {
  name: string;
  address: string;
  netmask: string;
  /** Directed broadcast address: `address | ~netmask`. */
  broadcast: string;
  /** Prefix length, e.g. 24. */
  cidr: number;
  mac: string;
  internal: boolean;
}

/** Parse dotted-quad IPv4 into an unsigned 32-bit integer; null if malformed. */
export function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

export function intToIpv4(value: number): string {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(
    '.',
  );
}

/** Directed broadcast address for an address/netmask pair. Throws on malformed input. */
export function computeBroadcast(address: string, netmask: string): string {
  const a = ipv4ToInt(address);
  const m = ipv4ToInt(netmask);
  if (a === null || m === null) throw new RangeError(`Invalid IPv4 address or netmask`);
  return intToIpv4(((a | ~m) >>> 0) >>> 0);
}

/** Number of leading one bits in a netmask. */
export function netmaskToCidr(netmask: string): number {
  const m = ipv4ToInt(netmask);
  if (m === null) throw new RangeError('Invalid netmask');
  let bits = 0;
  for (let i = 31; i >= 0 && ((m >>> i) & 1) === 1; i--) bits++;
  return bits;
}

/**
 * List the host's IPv4 interfaces. Loopback is included (flagged `internal`) because it is useful
 * for testing; the UI can filter it out.
 */
export function listIPv4Interfaces(): Ipv4Interface[] {
  const result: Ipv4Interface[] = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const info of addresses ?? []) {
      if (info.family !== 'IPv4') continue;
      result.push({
        name,
        address: info.address,
        netmask: info.netmask,
        broadcast: computeBroadcast(info.address, info.netmask),
        cidr: netmaskToCidr(info.netmask),
        mac: info.mac,
        internal: info.internal,
      });
    }
  }
  return result;
}

/**
 * Broadcast address to use when sending out of `interfaceAddress`, or the limited broadcast
 * `255.255.255.255` when no interface is given or it is not found.
 */
export function broadcastForInterface(interfaceAddress?: string): string {
  if (interfaceAddress) {
    const match = listIPv4Interfaces().find((i) => i.address === interfaceAddress);
    if (match) return match.broadcast;
  }
  return '255.255.255.255';
}
