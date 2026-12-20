import { defaultOutputConfig, outputConfigSchema } from '@beacon/core';
import type { ArtnetOverride, OutputConfig } from '@beacon/core';
import type { ArtNetDevice } from '@beacon/protocols';
import { describe, expect, it } from 'vitest';
import {
  analyze,
  applyBeaconAssignment,
  formatPortAddress,
} from '../src/hardware/artnet-assignments.js';
import { beaconRoutes, computeRouting } from '../src/hardware/artnet-routing.js';
import { LAN, automatic, config, device, offline, override, unicast } from './artnet-helpers.js';

function run(
  devices: ArtNetDevice[],
  cfg: OutputConfig,
  overrides: ArtnetOverride[] = [],
  pollsSent = 10,
  mapped: readonly ArtNetDevice[] = devices,
) {
  const routing = computeRouting({
    config: cfg,
    interfaces: [LAN],
    devices,
    mapped: new Set(mapped.map((d) => d.id)),
    overrides,
  });
  return analyze({
    devices,
    routing,
    overrides,
    localAddresses: new Set([LAN.address]),
    pollsSent,
    offlineAfterMissedPolls: 4,
  });
}
const kinds = (result: { flags: { kind: string }[] }) => result.flags.map((f) => f.kind);

describe('ports and universes', () => {
  it('formats a Port-Address as net:sub-net:universe', () => {
    expect(formatPortAddress(0)).toBe('0:0:0');
    expect(formatPortAddress(0x0123)).toBe('1:2:3');
  });

  it('is quiet when every port gets what it listens to, without any setup', () => {
    const cfg = config({ 1: [automatic()], 2: [automatic()] });
    expect(run([device('10.0.0.5', [0, 1])], cfg).flags).toEqual([]);
  });

  it('offers an Art-Net output for a port that listens to a universe Beacon does not send', () => {
    const { flags } = run([device('10.0.0.5', [0, 6])], config({ 1: [automatic()] }));
    expect(flags).toEqual([
      expect.objectContaining({
        kind: 'port-unfed',
        severity: 'warning',
        port: 2,
        params: { name: 'Node 10.0.0.5', port: 2, universe: 7 },
        fixes: [{ kind: 'add-output', universe: 7 }],
      }),
    ]);
  });

  it('offers to add the node to a universe that only goes elsewhere by unicast', () => {
    const { flags } = run([device('10.0.0.5', [6])], config({ 7: [unicast('10.0.0.9')] }), [], 0);
    expect(flags).toEqual([
      expect.objectContaining({
        kind: 'port-unfed',
        fixes: [{ kind: 'beacon-send', universe: 7, address: '10.0.0.5' }],
      }),
    ]);
  });

  it('flags a unicast universe that none of the node ports listens to', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')], 2: [unicast('10.0.0.5')] });
    expect(run([device('10.0.0.5', [0])], cfg).flags).toEqual([
      expect.objectContaining({
        kind: 'route-unheard',
        message: 'Beacon sends universe 2 to Node 10.0.0.5, but none of its ports listens to it',
        fixes: [{ kind: 'beacon-remove', universe: 2, address: '10.0.0.5' }],
      }),
    ]);
  });

  it('does not flag a node that is not mapped: nothing is sent to it on purpose', () => {
    const found = [device('10.0.0.5', [0, 1])];
    const routing = computeRouting({
      config: config({ 1: [automatic()] }),
      interfaces: [LAN],
      devices: found,
      mapped: new Set(),
      overrides: [],
    });
    const { flags } = analyze({
      devices: found,
      routing,
      overrides: [],
      localAddresses: new Set([LAN.address]),
      pollsSent: 10,
      offlineAfterMissedPolls: 4,
    });
    expect(flags).toEqual([]);
  });

  it('ignores ports switched to sACN, inputs and controllers', () => {
    const cfg = config({ 1: [automatic()] });
    const devices = [
      device('10.0.0.5', [], { ports: [{ direction: 'output', portAddress: 7, good: 0x81 }] }),
      device('10.0.0.6', [9], { style: 1 }),
      device('10.0.0.7', [], { ports: [{ direction: 'input', portAddress: 5 }] }),
    ];
    expect(run(devices, cfg).flags).toEqual([]);
  });

  it('warns softly when two ports of the network output a universe', () => {
    const cfg = config({ 3: [automatic()] });
    const { flags } = run([device('10.0.0.5', [2]), device('10.0.0.6', [2])], cfg);
    expect(flags).toEqual([
      expect.objectContaining({
        kind: 'duplicate-output',
        severity: 'notice',
        message: 'Universe 3 is output by more than one port: Node 10.0.0.5 1, Node 10.0.0.6 1',
        fixes: [],
      }),
    ]);
    const one = run([device('10.0.0.5', [2]), offline(device('10.0.0.6', [2]))], cfg);
    expect(kinds(one)).not.toContain('duplicate-output');
  });
});

describe('override flags', () => {
  const cfg = config({ 1: [automatic()], 2: [automatic()], 17: [automatic()] });
  const node = () => device('10.0.0.5', [0, 1]);

  it('are absent for an override that works', () => {
    const result = run([node(), device('10.0.0.6', [0])], cfg, [override('10.0.0.5', 1, 17)]);
    expect(result.flags).toEqual([]);
  });

  it('offer to add the missing Art-Net output, or to clear the override', () => {
    const { flags } = run([node()], cfg, [override('10.0.0.5', 1, 40)]);
    const flag = flags.find((f) => f.kind === 'override-no-output');
    expect(flag).toMatchObject({
      severity: 'warning',
      port: 1,
      params: { name: 'Node 10.0.0.5', port: 1, universe: 40 },
      fixes: [
        { kind: 'add-output', universe: 40 },
        { kind: 'override-clear', bindIndex: 1, slot: 0, port: 1 },
      ],
    });
  });

  it('report ports that share an address', () => {
    const shared = device('10.0.0.5', [0, 0]);
    expect(kinds(run([shared], cfg, [override('10.0.0.5', 1, 17)]))).toContain('override-shared');
    const conflict = run([shared], cfg, [override('10.0.0.5', 1, 17), override('10.0.0.5', 2, 2)]);
    expect(conflict.flags.find((f) => f.kind === 'override-conflict')).toMatchObject({
      port: 2,
      params: { other: 1, otherUniverse: 17, universe: 2 },
    });
  });

  it('say when an override takes the place of a unicast output', () => {
    const manual = config({ 1: [unicast('10.0.0.5')], 17: [automatic()] });
    const { flags } = run([device('10.0.0.5', [0])], manual, [override('10.0.0.5', 1, 17)]);
    expect(flags).toEqual([
      expect.objectContaining({
        kind: 'override-replaces-unicast',
        severity: 'notice',
        fixes: [{ kind: 'beacon-remove', universe: 1, address: '10.0.0.5' }],
      }),
    ]);
  });

  it('are not raised while discovery routing is off', () => {
    const off = config({ 1: [automatic()] }, { artnetDiscovery: false });
    const { flags } = run([device('10.0.0.5', [0])], off, [override('10.0.0.5', 1, 40)]);
    expect(flags.filter((f) => f.kind.startsWith('override'))).toEqual([]);
  });
});

describe('offline nodes', () => {
  it('flags a node Beacon sends to by unicast that has gone offline', () => {
    const cfg = config({ 1: [unicast('10.0.0.5')], 2: [unicast('10.0.0.5')] });
    expect(run([offline(device('10.0.0.5', [0, 1]))], cfg).flags).toEqual([
      expect.objectContaining({
        kind: 'node-offline',
        variant: 'unicast',
        message: 'Node 10.0.0.5 (10.0.0.5) is offline; Beacon sends universe 1, 2 to it',
        fixes: [{ kind: 'beacon-remove', address: '10.0.0.5' }],
      }),
    ]);
  });

  it('flags a node discovery or an override was sending to', () => {
    const cfg = config({ 1: [automatic()], 17: [automatic()] });
    const gone = offline(device('10.0.0.5', [0]));
    expect(run([gone], cfg).flags).toEqual([
      expect.objectContaining({ kind: 'node-offline', variant: 'auto', fixes: [] }),
    ]);
    expect(run([gone], cfg, [override('10.0.0.5', 1, 17)]).flags[0]?.params).toMatchObject({
      universes: '1, 17',
    });
  });

  it('does not flag an offline node that is not mapped', () => {
    const gone = offline(device('10.0.0.5', [0]));
    expect(run([gone], config({ 1: [automatic()] }), [], 10, []).flags).toEqual([]);
  });

  it('flags a mapped node that is offline, even when no universe reaches it', () => {
    const gone = offline(device('10.0.0.5', [5]));
    expect(run([gone], config({ 1: [automatic()] })).flags).toEqual([
      expect.objectContaining({ kind: 'node-offline', variant: 'mapped' }),
    ]);
  });

  it('flags a unicast address no device ever answered from, once discovery has had time', () => {
    const cfg = config({ 4: [unicast('10.0.0.9')] });
    expect(run([], cfg, [], 2).flags).toEqual([]);
    const late = run([], cfg, [], 4);
    expect(late.missing).toEqual([{ address: '10.0.0.9', universes: [4] }]);
    expect(late.flags[0]).toMatchObject({
      kind: 'node-offline',
      variant: 'missing',
      deviceId: null,
      address: '10.0.0.9',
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
    // The routes now send Port-Address 4 to that node and no longer Port-Address 2.
    const routes = beaconRoutes(after, [LAN]);
    const to = routes.filter((r) => r.addresses.includes('10.0.0.5'));
    expect(to.map((r) => [r.universe, r.portAddress])).toEqual([[3, 4]]);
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
      2: [unicast('10.0.0.5'), automatic()],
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

  it('adds an automatic Art-Net output, once, and enables the universe', () => {
    const before = defaultOutputConfig(); // universes 1-16 as sACN multicast
    const after = applyBeaconAssignment(before, { mode: 'add-output', universe: 3 });
    const entry = after.universes.find((u) => u.universe === 3);
    expect(entry?.outputs.map((o) => o.protocol)).toEqual(['sacn', 'artnet']);
    expect(entry?.outputs[1]).toMatchObject({ mode: 'broadcast' });
    expect(applyBeaconAssignment(after, { mode: 'add-output', universe: 3 })).toEqual(after);
    const created = applyBeaconAssignment(config({}), { mode: 'add-output', universe: 40 });
    expect(created.universes.map((u) => [u.universe, u.enabled])).toEqual([[40, true]]);
    // A unicast output counts: it stays as the Admin set it up.
    const manual = config({ 3: [unicast('10.0.0.5')] });
    expect(applyBeaconAssignment(manual, { mode: 'add-output', universe: 3 })).toEqual(manual);
  });
});
