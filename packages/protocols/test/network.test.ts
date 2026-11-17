import { describe, expect, it } from 'vitest';
import {
  broadcastForInterface,
  computeBroadcast,
  intToIpv4,
  ipv4ToInt,
  listIPv4Interfaces,
  netmaskToCidr,
} from '../src/index.js';

describe('network helpers', () => {
  it('computes directed broadcast addresses', () => {
    expect(computeBroadcast('192.168.1.50', '255.255.255.0')).toBe('192.168.1.255');
    expect(computeBroadcast('10.1.2.3', '255.0.0.0')).toBe('10.255.255.255');
    expect(computeBroadcast('172.16.5.130', '255.255.255.128')).toBe('172.16.5.255');
    expect(computeBroadcast('2.0.0.1', '255.255.255.255')).toBe('2.0.0.1');
    expect(computeBroadcast('192.168.1.50', '0.0.0.0')).toBe('255.255.255.255');
    expect(() => computeBroadcast('nope', '255.0.0.0')).toThrow(RangeError);
  });

  it('parses and formats IPv4', () => {
    expect(ipv4ToInt('1.2.3.4')).toBe(0x01020304);
    expect(ipv4ToInt('255.255.255.255')).toBe(0xffffffff);
    expect(ipv4ToInt('256.0.0.1')).toBeNull();
    expect(ipv4ToInt('1.2.3')).toBeNull();
    expect(intToIpv4(0xc0a80101)).toBe('192.168.1.1');
  });

  it('converts netmasks to prefix lengths', () => {
    expect(netmaskToCidr('255.255.255.0')).toBe(24);
    expect(netmaskToCidr('255.255.252.0')).toBe(22);
    expect(netmaskToCidr('0.0.0.0')).toBe(0);
    expect(netmaskToCidr('255.255.255.255')).toBe(32);
  });

  it('lists IPv4 interfaces with consistent fields', () => {
    const interfaces = listIPv4Interfaces();
    for (const i of interfaces) {
      expect(ipv4ToInt(i.address)).not.toBeNull();
      expect(i.broadcast).toBe(computeBroadcast(i.address, i.netmask));
      expect(i.cidr).toBe(netmaskToCidr(i.netmask));
    }
    const loopback = interfaces.find((i) => i.address === '127.0.0.1');
    if (loopback) expect(loopback.internal).toBe(true);
  });

  it('falls back to the limited broadcast for unknown interfaces', () => {
    expect(broadcastForInterface()).toBe('255.255.255.255');
    expect(broadcastForInterface('203.0.113.99')).toBe('255.255.255.255');
  });
});
