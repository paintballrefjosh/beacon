import { artnetOverrideId, outputConfigSchema } from '@beacon/core';
import type { ArtnetOverride, OutputConfig } from '@beacon/core';
import {
  ARTNET_POLL_REPLY_LENGTH,
  ArtNetDeviceRegistry,
  decodeArtNetPacket,
  encodeArtPollReply,
} from '@beacon/protocols';
import type { ArtNetDevice, ArtPollReplyOptions, ArtPollReplyPacket } from '@beacon/protocols';

// Pure Art-Net fixtures: output configurations, discovered devices and port overrides.

export const LAN = { name: 'eth0', address: '10.0.0.2', netmask: '255.255.255.0' };
export const OTHER = { name: 'eth1', address: '192.168.5.2', netmask: '255.255.255.0' };

/** A configuration with only the given universes (each a list of output targets). */
export function config(universes: Record<number, object[]>, extra: object = {}): OutputConfig {
  return outputConfigSchema.parse({
    ...extra,
    universes: Object.entries(universes).map(([universe, outputs]) => ({
      universe: Number(universe),
      outputs,
    })),
  });
}
export const unicast = (...addresses: string[]) => ({
  protocol: 'artnet',
  mode: 'unicast',
  unicastAddresses: addresses,
});
export const automatic = (extra: object = {}) => ({
  protocol: 'artnet',
  mode: 'broadcast',
  ...extra,
});

/** The MAC the fixtures give the node at `ip`. */
export const macOf = (ip: string): string =>
  `aa:bb:cc:00:00:${Number(ip.split('.')[3]).toString(16).padStart(2, '0')}`;

/** One online device with output ports at the given Port-Addresses. */
export function device(
  ip: string,
  outputs: number[],
  over: Partial<ArtPollReplyOptions> = {},
): ArtNetDevice {
  const registry = new ArtNetDeviceRegistry();
  const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
  encodeArtPollReply(buf, {
    ip,
    shortName: `Node ${ip}`,
    mac: macOf(ip),
    ports: outputs.map((portAddress) => ({ direction: 'output' as const, portAddress })),
    ...over,
  });
  registry.ingest(decodeArtNetPacket(buf) as ArtPollReplyPacket, ip, 0);
  return registry.devices()[0] as ArtNetDevice;
}

export const offline = (d: ArtNetDevice): ArtNetDevice => ({
  ...d,
  online: false,
  missedPolls: 9,
});

/** The override of output port `port` (from 1) of the node at `ip`. */
export function override(ip: string, port: number, universe: number): ArtnetOverride {
  const key = { deviceId: macOf(ip), bindIndex: 1, slot: port - 1 };
  return { ...key, id: artnetOverrideId(key), universe, deviceName: `Node ${ip}`, port };
}
