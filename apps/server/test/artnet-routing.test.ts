import type { ArtnetOverride, OutputConfig } from '@beacon/core';
import type { ArtNetDevice } from '@beacon/protocols';
import { describe, expect, it } from 'vitest';
import {
  beaconRoutes,
  computeRouting,
  routeReaches,
  universeOfAddress,
} from '../src/hardware/artnet-routing.js';
import type { Routing } from '../src/hardware/artnet-routing.js';
import {
  LAN,
  OTHER,
  automatic,
  config,
  device,
  macOf,
  offline,
  override,
  unicast,
} from './artnet-helpers.js';

function route(
  cfg: OutputConfig,
  devices: ArtNetDevice[],
  overrides: ArtnetOverride[] = [],
  interfaces = [LAN],
  mapped: readonly ArtNetDevice[] = devices,
): Routing {
  return computeRouting({
    config: cfg,
    interfaces,
    devices,
    mapped: new Set(mapped.map((d) => d.id)),
    overrides,
  });
}

/**
 * What the engine is told, across its transports: replaced destinations by the universe's
 * default or custom Port-Address + 1, and the extra (override) streams.
 */
function told(routing: Routing) {
  const entries = Object.values(routing.table);
  return {
    destinations: Object.fromEntries(
      entries.flatMap((e) => Object.entries(e.destinations).map(([u, d]) => [u, d.addresses])),
    ),
    remaps: entries.flatMap((e) => e.remaps.map((r) => [r.universe, r.portAddress, r.addresses])),
  };
}
const feeds = (routing: Routing, ip: string, port = 1) =>
  routing.feeds.get(`${macOf(ip)}/1/${port - 1}`);

const NOTHING = { destinations: {}, remaps: [] };

describe('Beacon routes', () => {
  it('map a universe to Port-Address N-1 unless the output says otherwise', () => {
    const routes = beaconRoutes(
      config({ 1: [automatic()], 3: [unicast('10.0.0.5')], 4: [automatic({ portAddress: 20 })] }),
      [LAN],
    );
    const rows = [...routes].sort((a, b) => a.universe - b.universe);
    expect(rows.map((r) => [r.universe, r.portAddress, r.mode])).toEqual([
      [1, 0, 'broadcast'],
      [3, 2, 'unicast'],
      [4, 20, 'broadcast'],
    ]);
    // The same mapping read backwards: a custom portAddress wins over the default.
    expect(universeOfAddress(routes, 0)).toBe(1);
    expect(universeOfAddress(routes, 20)).toBe(4);
    expect(universeOfAddress(routes, 7)).toBe(8);
  });

  it('skip sACN, Enttec and disabled universes', () => {
    const cfg = config({ 1: [{ protocol: 'sacn' }], 3: [{ protocol: 'enttec' }] });
    expect(beaconRoutes(cfg, [LAN])).toEqual([]);
  });

  it('say whether a node is on the segment of an output', () => {
    const [named, other, any] = beaconRoutes(
      config({
        1: [automatic({ interface: 'eth0' })],
        2: [automatic({ interface: 'eth1' })],
        3: [automatic()],
      }),
      [LAN, OTHER],
    );
    expect(routeReaches(named!, '10.0.0.77')).toBe(true);
    expect(routeReaches(other!, '10.0.0.77')).toBe(false);
    // No named interface: the system picks, so assume it reaches.
    expect(routeReaches(any!, '172.16.0.9')).toBe(true);
  });
});

describe('automatic outputs', () => {
  const cfg = config({ 1: [automatic()], 2: [automatic()] });

  const SILENT = { destinations: { 1: [], 2: [] }, remaps: [] };

  it('never broadcast by themselves: with no node mapped they send nothing', () => {
    expect(told(route(cfg, []))).toEqual(SILENT);
    const found = [device('10.0.0.5', [0])];
    const routing = route(cfg, found, [], [LAN], []);
    expect(told(routing)).toEqual(SILENT);
    expect(routing.targets).toEqual([]);
    expect(feeds(routing, '10.0.0.5')).toEqual([]);
  });

  it('unicast to the mapped nodes that listen, and send nothing for the rest', () => {
    const routing = route(cfg, [device('10.0.0.6', [0]), device('10.0.0.5', [0, 9])]);
    expect(told(routing)).toEqual({
      destinations: { 1: ['10.0.0.5', '10.0.0.6'], 2: [] },
      remaps: [],
    });
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 1, via: 'auto' }]);
    // Nothing starts being sent because a node asks for it.
    expect(feeds(routing, '10.0.0.5', 2)).toEqual([]);
  });

  it('send to a node that is not mapped nothing at all', () => {
    const nodes = [device('10.0.0.5', [0]), device('10.0.0.6', [0])];
    const routing = route(cfg, nodes, [], [LAN], [nodes[1]!]);
    expect(told(routing).destinations).toEqual({ 1: ['10.0.0.6'], 2: [] });
    expect(feeds(routing, '10.0.0.5')).toEqual([]);
  });

  it('broadcast only when the output says so, to every node, mapped or not', () => {
    const loud = config({ 1: [automatic({ broadcast: true })], 2: [automatic()] });
    const nodes = [device('10.0.0.5', [0]), device('10.0.0.6', [1])];
    const routing = route(loud, nodes, [], [LAN], [nodes[1]!]);
    // Universe 1 broadcasts as configured (no entry); universe 2 goes to its mapped node.
    expect(told(routing).destinations).toEqual({ 2: ['10.0.0.6'] });
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 1, via: 'broadcast' }]);
    expect(feeds(routing, '10.0.0.6')).toEqual([{ universe: 2, via: 'auto' }]);
  });

  it('never extend a unicast output', () => {
    const routing = route(config({ 1: [unicast('10.0.0.9')] }), [device('10.0.0.5', [0])]);
    expect(told(routing)).toEqual(NOTHING);
    expect(feeds(routing, '10.0.0.5')).toEqual([]);
  });

  it('send one packet to a node that a unicast output already covers', () => {
    const both = config({ 1: [unicast('10.0.0.5'), automatic()] });
    const alone = route(both, [device('10.0.0.5', [0])]);
    // The automatic output is silent: the universe reaches its node already.
    expect(told(alone)).toEqual({ destinations: { 1: [] }, remaps: [] });
    expect(feeds(alone, '10.0.0.5')).toEqual([{ universe: 1, via: 'unicast' }]);
    // Another node on the same universe gets it from the automatic output only.
    const two = route(both, [device('10.0.0.5', [0]), device('10.0.0.6', [0])]);
    expect(told(two)).toEqual({ destinations: { 1: ['10.0.0.6'] }, remaps: [] });
  });

  it('give a Port-Address at a node one universe only', () => {
    // Universe 7 is set up to go to the node as Port-Address 0, which universe 1 maps to.
    const cfg = config({
      1: [automatic()],
      7: [{ ...unicast('10.0.0.5'), portAddress: 0 }],
    });
    const routing = route(cfg, [device('10.0.0.5', [0])]);
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 7, via: 'unicast' }]);
    // Universe 1 has the node's Port-Address too, but sends it nothing.
    expect(told(routing).destinations).toMatchObject({ 1: [] });
  });

  it('prefer the output that sets the Port-Address itself', () => {
    const cfg = config({ 1: [automatic()], 5: [automatic({ portAddress: 0 })] });
    const routing = route(cfg, [device('10.0.0.5', [0])]);
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 5, via: 'auto' }]);
  });

  it('use the output whose interface reaches the node', () => {
    const cfg = config({ 1: [automatic({ interface: 'eth1' })] });
    const routing = route(cfg, [device('10.0.0.5', [0])], [], [LAN, OTHER]);
    expect(told(routing)).toEqual({ destinations: { 1: [] }, remaps: [] });
  });

  it('ignore controllers, this computer, inputs and ports that do not output DMX', () => {
    const devices = [
      device('10.0.0.5', [0], { style: 1 }),
      device('10.0.0.6', [0], { style: 5 }),
      device('10.0.0.2', [0]),
      device('10.0.0.7', [], { ports: [{ direction: 'input', portAddress: 0 }] }),
      device('10.0.0.8', [], { ports: [{ direction: 'output', portAddress: 0, good: 0x81 }] }),
    ];
    const routing = route(config({ 1: [automatic()] }), devices);
    expect(told(routing)).toEqual({ destinations: { 1: [] }, remaps: [] });
    expect(routing.targets).toEqual([]);
  });

  it('keep sending to a mapped node that is offline, at its last address', () => {
    const gone = offline(device('10.0.0.5', [0]));
    expect(told(route(cfg, [gone])).destinations).toEqual({ 1: ['10.0.0.5'], 2: [] });
    const left = route(cfg, [gone, device('10.0.0.6', [0])]);
    expect(told(left).destinations).toEqual({ 1: ['10.0.0.5', '10.0.0.6'], 2: [] });
    // One that was never mapped gets nothing, online or not.
    expect(told(route(cfg, [gone], [], [LAN], [])).destinations).toEqual({ 1: [], 2: [] });
  });

  it('send only to unicast and broadcast outputs when discovery routing is off', () => {
    const off = config(
      { 1: [automatic(), unicast('10.0.0.5')], 2: [automatic()] },
      { artnetDiscovery: false },
    );
    const routing = route(off, [device('10.0.0.5', [0, 1])], [override('10.0.0.5', 2, 1)]);
    expect(told(routing)).toEqual({ destinations: { 1: [], 2: [] }, remaps: [] });
    expect([...routing.overrides.values()]).toEqual(['off']);
  });
});

describe('port overrides', () => {
  const cfg = config({ 1: [automatic()], 2: [automatic()], 17: [automatic()] });

  it('send the override universe to one port, as the address it listens to', () => {
    const routing = route(cfg, [device('10.0.0.5', [0, 1])], [override('10.0.0.5', 1, 17)]);
    expect(told(routing).remaps).toEqual([[17, 0, ['10.0.0.5']]]);
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 17, via: 'override' }]);
    // The other port is untouched.
    expect(feeds(routing, '10.0.0.5', 2)).toEqual([{ universe: 2, via: 'auto' }]);
    // Universe 1 is not broadcast over the override.
    expect(told(routing).destinations).toEqual({ 1: [], 2: ['10.0.0.5'], 17: [] });
  });

  it('leave the node universe to the other nodes that listen to it', () => {
    const routing = route(
      cfg,
      [device('10.0.0.5', [0]), device('10.0.0.6', [0])],
      [override('10.0.0.5', 1, 17)],
    );
    expect(told(routing).destinations).toEqual({ 1: ['10.0.0.6'], 2: [], 17: [] });
    expect(told(routing).remaps).toEqual([[17, 0, ['10.0.0.5']]]);
  });

  it('follow the node to a new IP address', () => {
    const moved = { ...device('10.0.0.5', [0]), ip: '10.0.0.99' };
    moved.ports = moved.ports.map((p) => ({ ...p, ip: '10.0.0.99' }));
    const routing = route(cfg, [moved], [override('10.0.0.5', 1, 17)]);
    expect(told(routing).remaps).toEqual([[17, 0, ['10.0.0.99']]]);
  });

  it('replace a unicast output of another universe on that address', () => {
    const manual = config({ 1: [unicast('10.0.0.5', '10.0.0.9')], 17: [automatic()] });
    const routing = route(manual, [device('10.0.0.5', [0])], [override('10.0.0.5', 1, 17)]);
    expect(told(routing).destinations).toMatchObject({ 1: ['10.0.0.9'] });
    expect(told(routing).remaps).toEqual([[17, 0, ['10.0.0.5']]]);
    expect(routing.targets[0]?.replaced).toEqual([1]);
  });

  it('add no stream when a unicast output already sends exactly that', () => {
    const manual = config({ 17: [{ ...unicast('10.0.0.5'), portAddress: 0 }] });
    const routing = route(manual, [device('10.0.0.5', [0])], [override('10.0.0.5', 1, 17)]);
    expect(told(routing)).toEqual(NOTHING);
    expect(feeds(routing, '10.0.0.5')).toEqual([{ universe: 17, via: 'override' }]);
  });

  it('claim the port even when the universe has no Art-Net output', () => {
    const routing = route(cfg, [device('10.0.0.5', [0])], [override('10.0.0.5', 1, 40)]);
    expect([...routing.overrides.values()]).toEqual(['no-output']);
    expect(told(routing).remaps).toEqual([]);
    expect(feeds(routing, '10.0.0.5')).toEqual([]);
    expect(told(routing).destinations).toMatchObject({ 1: [] });
  });

  it('say when no output of the universe reaches the node', () => {
    const far = config({ 17: [automatic({ interface: 'eth1' })] });
    const routing = route(
      far,
      [device('10.0.0.5', [0])],
      [override('10.0.0.5', 1, 17)],
      [LAN, OTHER],
    );
    expect([...routing.overrides.values()]).toEqual(['unreachable']);
  });

  it('let the lowest port decide for ports that share an address', () => {
    const routing = route(
      cfg,
      [device('10.0.0.5', [0, 0])],
      [override('10.0.0.5', 2, 2), override('10.0.0.5', 1, 17)],
    );
    expect(Object.fromEntries(routing.overrides)).toEqual({
      [override('10.0.0.5', 1, 17).id]: 'active',
      [override('10.0.0.5', 2, 2).id]: 'shadowed',
    });
    expect(told(routing).remaps).toEqual([[17, 0, ['10.0.0.5']]]);
    expect(feeds(routing, '10.0.0.5', 2)).toEqual([{ universe: 17, via: 'override' }]);
  });

  it('keep applying to a mapped node that is away, and do nothing for one that is not mapped', () => {
    const gone = offline(device('10.0.0.5', [0]));
    const kept = route(cfg, [gone], [override('10.0.0.5', 1, 17)]);
    expect([...kept.overrides.values()]).toEqual(['active']);
    expect(told(kept).remaps).toEqual([[17, 0, ['10.0.0.5']]]);
    const unmapped = route(cfg, [gone], [override('10.0.0.5', 1, 17)], [LAN], []);
    expect([...unmapped.overrides.values()]).toEqual(['absent']);
    expect(told(unmapped).remaps).toEqual([]);
  });
});
