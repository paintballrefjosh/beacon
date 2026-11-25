import { defaultOutputConfig, outputConfigSchema } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';
import {
  ARTNET_POLL_REPLY_LENGTH,
  ArtNetDeviceRegistry,
  decodeArtNetPacket,
  encodeArtPollReply,
} from '@beacon/protocols';
import type { ArtNetDevice, ArtPollReplyOptions, ArtPollReplyPacket } from '@beacon/protocols';
import { describe, expect, it } from 'vitest';
import {
  analyze,
  applyBeaconAssignment,
  beaconRoutes,
  feedsOf,
  formatPortAddress,
  planNodeProgram,
  routeReaches,
} from '../src/hardware/artnet-assignments.js';

const LAN = { name: 'eth0', address: '10.0.0.2', netmask: '255.255.255.0' };
const OTHER = { name: 'eth1', address: '192.168.5.2', netmask: '255.255.255.0' };

/** A configuration with only the given universes (each a list of output targets). */
function config(universes: Record<number, object[]>): OutputConfig {
  return outputConfigSchema.parse({
    universes: Object.entries(universes).map(([universe, outputs]) => ({
      universe: Number(universe),
      outputs,
    })),
  });
}
const unicast = (...addresses: string[]) => ({
  protocol: 'artnet',
  mode: 'unicast',
  unicastAddresses: addresses,
});
const broadcast = (extra: object = {}) => ({ protocol: 'artnet', mode: 'broadcast', ...extra });

let macCounter = 0;
/** One online device with output ports at the given Port-Addresses. */
function device(
  ip: string,
  outputs: number[],
  over: Partial<ArtPollReplyOptions> = {},
): ArtNetDevice {
  const registry = new ArtNetDeviceRegistry();
  const mac = `aa:bb:cc:00:00:${(++macCounter).toString(16).padStart(2, '0')}`;
  const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
  encodeArtPollReply(buf, {
    ip,
    shortName: `Node ${ip}`,
    mac,
    status1: 0x20, // programmable over the network
    ports: outputs.map((portAddress) => ({ direction: 'output' as const, portAddress })),
    ...over,
  });
  registry.ingest(decodeArtNetPacket(buf) as ArtPollReplyPacket, ip, 0);
  return registry.devices()[0] as ArtNetDevice;
}

const offline = (d: ArtNetDevice): ArtNetDevice => ({ ...d, online: false, missedPolls: 9 });

function run(devices: ArtNetDevice[], cfg: OutputConfig, interfaces = [LAN], pollsSent = 10) {
  return analyze({
    devices,
    routes: beaconRoutes(cfg, interfaces),
    pollsSent,
    offlineAfterMissedPolls: 4,
  });
}

describe('Beacon routes', () => {
  it('map a universe to Port-Address N-1 unless the output says otherwise', () => {
    const routes = beaconRoutes(
      config({ 1: [broadcast()], 3: [unicast('10.0.0.5')], 4: [broadcast({ portAddress: 20 })] }),
      [LAN],
    );
    expect(routes.map((r) => [r.universe, r.portAddress, r.mode])).toEqual([
      [1, 0, 'broadcast'],
      [3, 2, 'unicast'],
      [4, 20, 'broadcast'],
    ]);
  });

  it('skip sACN, Enttec and disabled universes', () => {
    const cfg = outputConfigSchema.parse({
      universes: [
        { universe: 1, outputs: [{ protocol: 'sacn' }] },
        { universe: 2, enabled: false, outputs: [broadcast()] },
        { universe: 3, outputs: [{ protocol: 'enttec' }] },
      ],
    });
    expect(beaconRoutes(cfg, [LAN])).toEqual([]);
  });

  it('say which sends reach a node: unicast by address, broadcast by interface subnet', () => {
    const [uni, bcast, bcastOther, bcastAny] = beaconRoutes(
      config({
        1: [unicast('10.0.0.5')],
        2: [broadcast({ interface: 'eth0' })],
        3: [broadcast({ interface: 'eth1' })],
        4: [broadcast()],
      }),
      [LAN, OTHER],
    );
    expect(routeReaches(uni!, '10.0.0.5')).toBe('unicast');
    expect(routeReaches(uni!, '10.0.0.6')).toBeNull();
    expect(routeReaches(bcast!, '10.0.0.77')).toBe('broadcast');
    expect(routeReaches(bcastOther!, '10.0.0.77')).toBeNull();
    // No named interface: the system picks, so assume it reaches.
    expect(routeReaches(bcastAny!, '172.16.0.9')).toBe('broadcast');
  });

  it('feed a port with the universes sent as its Port-Address, preferring unicast', () => {
    const routes = beaconRoutes(
      config({ 3: [broadcast(), unicast('10.0.0.5')], 9: [broadcast()] }),
      [LAN],
    );
    expect(feedsOf(routes, '10.0.0.5', 2)).toEqual([{ universe: 3, via: 'unicast' }]);
    expect(feedsOf(routes, '10.0.0.6', 2)).toEqual([{ universe: 3, via: 'broadcast' }]);
    expect(feedsOf(routes, '10.0.0.5', 5)).toEqual([]);
  });

  it('format a Port-Address as net:sub-net:universe', () => {
    expect(formatPortAddress(0)).toBe('0:0:0');
    expect(formatPortAddress(0x0123)).toBe('1:2:3');
  });
});

describe('mismatch flags', () => {
  it('is quiet when every port listens to what Beacon sends it', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')], 2: [unicast('10.0.0.5')] });
    expect(run([device('10.0.0.5', [0, 1])], cfg).flags).toEqual([]);
    // Broadcast universes are heard by every port that has them.
    expect(
      run([device('10.0.0.5', [0, 1])], config({ 1: [broadcast()], 2: [broadcast()] })).flags,
    ).toEqual([]);
  });

  it('pairs a port that listens elsewhere with the unicast universe it misses', () => {
    // Port 2 is on universe 5 (Port-Address 4); Beacon sends universe 3 to the node.
    const cfg = config({ 1: [unicast('10.0.0.5')], 3: [unicast('10.0.0.5')] });
    const { flags } = run([device('10.0.0.5', [0, 4])], cfg);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: 'universe-mismatch',
      severity: 'warning',
      port: 2,
      message: 'Port 2 is set to universe 5 on the device; Beacon sends universe 3 to it',
    });
    expect(flags[0]?.fixes).toEqual([
      expect.objectContaining({
        kind: 'node-program',
        port: 2,
        slot: 1,
        bindIndex: 1,
        portAddress: 2,
        universe: 3,
      }),
      // Keep the show's universe 3 and send it as the Port-Address the port listens to.
      { kind: 'beacon-send', universe: 3, address: '10.0.0.5', portAddress: 4 },
    ]);
  });

  it('offers no node fix when the node cannot be programmed over the network', () => {
    const cfg = config({ 3: [unicast('10.0.0.5')] });
    const panel = run([device('10.0.0.5', [4], { status1: 0x10 })], cfg).flags[0];
    expect(panel?.kind).toBe('universe-mismatch');
    expect(panel?.fixes.map((f) => f.kind)).toEqual(['beacon-send']);
    expect(panel?.hint).toMatch(/on the device itself/);
    const unknown = run([device('10.0.0.5', [4], { status1: 0x00 })], cfg).flags[0];
    expect(unknown?.fixes.map((f) => f.kind)).toEqual(['beacon-send']);
    expect(unknown?.hint).toMatch(/does not say/);
  });

  it('flags a port that listens to a universe Beacon does not send', () => {
    const cfg = config({ 1: [broadcast()] });
    const { flags } = run([device('10.0.0.5', [0, 6])], cfg);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: 'port-unfed',
      port: 2,
      message: 'Port 2 listens to universe 7; Beacon does not send it to this node',
      fixes: [{ kind: 'beacon-send', universe: 7, address: '10.0.0.5' }],
    });
  });

  it('flags a unicast universe that none of the node ports listens to', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')], 2: [unicast('10.0.0.5')] });
    const { flags } = run([device('10.0.0.5', [0])], cfg);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      kind: 'route-unheard',
      message: 'Beacon sends universe 2 to Node 10.0.0.5, but none of its ports listens to it',
      fixes: [{ kind: 'beacon-remove', universe: 2, address: '10.0.0.5' }],
    });
  });

  it('does not call a broadcast universe unheard: nodes pick what they want from a broadcast', () => {
    const cfg = config({ 1: [broadcast()], 9: [broadcast()] });
    expect(run([device('10.0.0.5', [0])], cfg).flags).toEqual([]);
  });

  it('names the Art-Net address when Beacon sends a universe as another Port-Address', () => {
    const cfg = config({ 3: [{ ...unicast('10.0.0.5'), portAddress: 0x0021 }] });
    const flag = run([device('10.0.0.5', [4])], cfg).flags[0];
    expect(flag?.message).toBe(
      'Port 1 is set to universe 5 on the device; Beacon sends universe 3 (Art-Net 0:2:1) to it',
    );
  });

  it('ignores ports switched to sACN and nodes that are controllers', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')] });
    const sacn = device('10.0.0.5', [7], {
      ports: [{ direction: 'output', portAddress: 7, good: 0x81 }],
    });
    // The sACN port is not an Art-Net listener: only the unheard unicast universe remains.
    expect(run([sacn], cfg).flags.map((f) => f.kind)).toEqual(['route-unheard']);
    const console_ = device('10.0.0.6', [9], { style: 1 });
    expect(run([console_], config({ 1: [broadcast()] })).flags).toEqual([]);
  });

  it('only counts input ports as inputs, not as listeners', () => {
    const cfg = config({ 1: [broadcast()] });
    const node = device('10.0.0.5', [], {
      ports: [{ direction: 'input', portAddress: 5 }],
    });
    expect(run([node], cfg).flags).toEqual([]);
  });
});

describe('duplicate outputs', () => {
  it('warns softly when two nodes output a universe Beacon sends', () => {
    const cfg = config({ 3: [broadcast()] });
    const a = device('10.0.0.5', [2]);
    const b = device('10.0.0.6', [0, 2]);
    const { flags } = run([a, b], cfg);
    const dup = flags.find((f) => f.kind === 'duplicate-output');
    expect(dup).toMatchObject({
      severity: 'notice',
      message: 'Universe 3 is output by Node 10.0.0.5 port 1 and Node 10.0.0.6 port 2',
      fixes: [],
    });
    // The other port of the second node listens to a universe Beacon does not send.
    expect(flags.filter((f) => f.kind !== 'duplicate-output').map((f) => f.kind)).toEqual([
      'port-unfed',
    ]);
  });

  it('leaves two nodes sharing a universe Beacon never sends alone', () => {
    const { flags } = run(
      [device('10.0.0.5', [9]), device('10.0.0.6', [9])],
      config({ 1: [broadcast()] }),
    );
    expect(flags.some((f) => f.kind === 'duplicate-output')).toBe(false);
  });

  it('does not count an offline node', () => {
    const cfg = config({ 3: [broadcast()] });
    const { flags } = run([device('10.0.0.5', [2]), offline(device('10.0.0.6', [2]))], cfg);
    expect(flags.some((f) => f.kind === 'duplicate-output')).toBe(false);
  });
});

describe('offline nodes', () => {
  it('flags a node Beacon sends to by unicast that has gone offline', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')], 2: [unicast('10.0.0.5')] });
    const { flags } = run([offline(device('10.0.0.5', [0, 1]))], cfg);
    expect(flags).toEqual([
      expect.objectContaining({
        kind: 'node-offline',
        message: 'Node 10.0.0.5 (10.0.0.5) is offline; Beacon sends universe 1, 2 to it',
        fixes: [{ kind: 'beacon-remove', address: '10.0.0.5' }],
      }),
    ]);
  });

  it('does not flag an offline node Beacon does not send to', () => {
    const cfg = config({ 1: [broadcast()] });
    expect(run([offline(device('10.0.0.5', [0]))], cfg).flags).toEqual([]);
  });

  it('flags a unicast address no device ever answered from, once discovery has had time', () => {
    const cfg = config({ 4: [unicast('10.0.0.9')] });
    const early = run([], cfg, [LAN], 2);
    expect(early.flags).toEqual([]);
    const late = run([], cfg, [LAN], 4);
    expect(late.missing).toEqual([{ address: '10.0.0.9', universes: [4] }]);
    expect(late.flags[0]).toMatchObject({
      kind: 'node-offline',
      deviceId: null,
      address: '10.0.0.9',
      message: 'No Art-Net device answers at 10.0.0.9; Beacon sends universe 4 to it',
    });
  });
});

describe('changing the output configuration', () => {
  it('sends a universe to the node by unicast, next to what it already has', () => {
    const before = defaultOutputConfig(); // universes 1-16 as sACN multicast
    const after = applyBeaconAssignment(before, {
      mode: 'beacon',
      universe: 3,
      address: '10.0.0.5',
    });
    const entry = after.universes.find((u) => u.universe === 3);
    expect(entry?.outputs).toHaveLength(2);
    expect(entry?.outputs[1]).toMatchObject({
      protocol: 'artnet',
      mode: 'unicast',
      unicastAddresses: ['10.0.0.5'],
    });
    // The input is untouched.
    expect(before.universes.find((u) => u.universe === 3)?.outputs).toHaveLength(1);
  });

  it('adds the address to an existing unicast Art-Net output instead of a new one', () => {
    const before = config({ 3: [unicast('10.0.0.5')] });
    const once = applyBeaconAssignment(before, {
      mode: 'beacon',
      universe: 3,
      address: '10.0.0.6',
    });
    expect(once.universes[0]?.outputs).toHaveLength(1);
    expect(once.universes[0]?.outputs[0]).toMatchObject({
      unicastAddresses: ['10.0.0.5', '10.0.0.6'],
    });
    const twice = applyBeaconAssignment(once, { mode: 'beacon', universe: 3, address: '10.0.0.6' });
    expect(twice).toEqual(once);
  });

  it('creates and enables the universe when it is missing or off', () => {
    const created = applyBeaconAssignment(config({}), {
      mode: 'beacon',
      universe: 20,
      address: '10.0.0.5',
    });
    expect(created.universes.map((u) => [u.universe, u.enabled])).toEqual([[20, true]]);
    const off = outputConfigSchema.parse({
      universes: [{ universe: 2, enabled: false, outputs: [] }],
    });
    expect(
      applyBeaconAssignment(off, { mode: 'beacon', universe: 2, address: '10.0.0.5' }).universes[0]
        ?.enabled,
    ).toBe(true);
  });

  it('sends the universe as the port address the device listens to (portAddress)', () => {
    // Universe 3 goes to the node as Port-Address 2 today; its port listens to 4.
    const before = config({ 3: [unicast('10.0.0.5', '10.0.0.6')] });
    const after = applyBeaconAssignment(before, {
      mode: 'beacon',
      universe: 3,
      address: '10.0.0.5',
      portAddress: 4,
    });
    const outputs = after.universes[0]?.outputs;
    expect(outputs).toHaveLength(2);
    // The other node keeps the default address; this one moved to Port-Address 4.
    expect(outputs?.[0]).toMatchObject({ unicastAddresses: ['10.0.0.6'] });
    expect(outputs?.[1]).toMatchObject({ unicastAddresses: ['10.0.0.5'], portAddress: 4 });
    // The routes now feed port address 4 of that node and no longer port address 2.
    const routes = beaconRoutes(after, [LAN]);
    expect(feedsOf(routes, '10.0.0.5', 4)).toEqual([{ universe: 3, via: 'unicast' }]);
    expect(feedsOf(routes, '10.0.0.5', 2)).toEqual([]);
  });

  it('gives a Port-Address at the node to one universe only', () => {
    // Universe 1 reaches the node as Port-Address 0; assigning universe 4 to that port takes over.
    const before = config({ 1: [unicast('10.0.0.5')], 4: [] });
    const after = applyBeaconAssignment(before, {
      mode: 'beacon',
      universe: 4,
      address: '10.0.0.5',
      portAddress: 0,
    });
    expect(after.universes.find((u) => u.universe === 1)?.outputs).toEqual([]);
    expect(after.universes.find((u) => u.universe === 4)?.outputs[0]).toMatchObject({
      unicastAddresses: ['10.0.0.5'],
      portAddress: 0,
    });
  });

  it('writes no portAddress when it is the default one', () => {
    const after = applyBeaconAssignment(config({}), {
      mode: 'beacon',
      universe: 6,
      address: '10.0.0.5',
      portAddress: 5,
    });
    expect(after.universes[0]?.outputs[0]).not.toHaveProperty('portAddress', 5);
    expect(beaconRoutes(after, [LAN])[0]?.portAddress).toBe(5);
  });

  it('stops sending to an address: one universe or all, dropping outputs left empty', () => {
    const before = config({
      1: [unicast('10.0.0.5'), unicast('10.0.0.6')],
      2: [unicast('10.0.0.5'), broadcast()],
    });
    const one = applyBeaconAssignment(before, {
      mode: 'beacon-remove',
      universe: 1,
      address: '10.0.0.5',
    });
    expect(one.universes[0]?.outputs).toHaveLength(1);
    expect(one.universes[1]?.outputs).toHaveLength(2);
    const all = applyBeaconAssignment(before, { mode: 'beacon-remove', address: '10.0.0.5' });
    expect(all.universes[0]?.outputs).toHaveLength(1);
    expect(all.universes[1]?.outputs).toEqual([expect.objectContaining({ mode: 'broadcast' })]);
  });
});

describe('ArtAddress plan', () => {
  it('programs just the universe nibble when net and sub-net already match', () => {
    const node = device('10.0.0.5', [0x0010, 0x0011]);
    expect(planNodeProgram(node, 1, 1, 0x0013)).toEqual({
      bindIndex: 1,
      net: undefined,
      subNet: undefined,
      swOut: [undefined, 3, undefined, undefined],
      alsoMoved: [],
    });
  });

  it('sends net and sub-net when they change, and names the ports that move with them', () => {
    const node = device('10.0.0.5', [0x0000, 0x0001, 0x0002]);
    expect(planNodeProgram(node, 1, 0, 0x0412)).toEqual({
      bindIndex: 1,
      net: 4,
      subNet: 1,
      swOut: [2, undefined, undefined, undefined],
      alsoMoved: [2, 3],
    });
  });

  it('addresses a node without binding as bind index 1, and finds no such port', () => {
    const old = device('10.0.0.5', [0], { bindIndex: 0 });
    expect(planNodeProgram(old, 0, 0, 5)?.bindIndex).toBe(1);
    expect(planNodeProgram(old, 0, 3, 5)).toBeNull();
    expect(planNodeProgram(old, 2, 0, 5)).toBeNull();
  });
});
