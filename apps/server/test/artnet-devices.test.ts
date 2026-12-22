import { outputConfigSchema } from '@beacon/core';
import type { ArtnetAssignResult, ArtnetSnapshot, OutputConfig } from '@beacon/core';
import type { Ipv4Interface } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { FakeArtnetNetwork } from '../src/hardware/fake-artnet.js';
import type { FakeArtnetNode, FakeArtnetNodeSpec } from '../src/hardware/fake-artnet.js';
import { api, disposeAll, makeServer, makeTempDir, onDispose, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { TestSocket, closeSockets, sleep } from './ws-helpers.js';

afterEach(async () => {
  closeSockets();
  await disposeAll();
});

const LAN: Ipv4Interface = {
  name: 'eth0',
  address: '10.0.0.2',
  netmask: '255.255.255.0',
  broadcast: '10.0.0.255',
  cidr: 24,
  mac: '00:11:22:33:44:55',
  internal: false,
};

const unicast = (...addresses: string[]) => ({
  protocol: 'artnet',
  mode: 'unicast',
  unicastAddresses: addresses,
});
const automatic = { protocol: 'artnet' };

const FAST = { pollIntervalMs: 60, settleMs: 150, offlineAfterMissedPolls: 3 };

const options = (fake: FakeArtnetNetwork, engine: FakeEngine) => ({
  engine,
  network: { listInterfaces: () => [LAN], discoverArtNetNodes: () => Promise.resolve([]) },
  hardware: { artnetSocket: fake.createSocket, artnetDevices: FAST },
});

/** A server whose Art-Net socket is a fake network with the given nodes on it. */
async function setup(nodes: FakeArtnetNodeSpec[]) {
  const fake = new FakeArtnetNetwork('10.0.0.2');
  onDispose(() => fake.stop());
  const started: FakeArtnetNode[] = [];
  for (const spec of nodes) started.push(await fake.addNode(spec));
  const engine = new FakeEngine();
  const h = await harness({ server: options(fake, engine) });
  return { fake, nodes: started, h, engine };
}

const BOX_A: FakeArtnetNodeSpec = {
  address: '10.0.0.5',
  mac: 'aa:bb:cc:00:00:05',
  shortName: 'Stage Box',
  longName: 'Stage left DMX box',
  estaManufacturer: 0x454e,
  outputs: [0, 4],
};
const BOX_B: FakeArtnetNodeSpec = {
  address: '10.0.0.6',
  mac: 'aa:bb:cc:00:00:06',
  shortName: 'FOH Box',
  outputs: [1],
};

async function putOutputs(h: Harness, universes: unknown[], extra: object = {}) {
  const res = await api<OutputConfig>(h.server, 'PUT', v1('/outputs'), {
    cookie: h.admin.cookie,
    body: outputConfigSchema.parse({ ...extra, universes }),
  });
  expect(res.status).toBe(200);
  return res.body;
}

const snapshot = async (h: Harness) =>
  (
    await api<ArtnetSnapshot>(h.server, 'GET', v1('/outputs/artnet/devices'), {
      cookie: h.admin.cookie,
    })
  ).body;

async function watch(h: Harness): Promise<TestSocket> {
  const url = await h.server.listen();
  const socket = await TestSocket.connect(url, { cookie: h.admin.cookie });
  await socket.request({ id: 's1', type: 'subscribe', topics: ['artnet'] });
  return socket;
}

/** Wait for a pushed snapshot that satisfies `test`. */
async function until(
  socket: TestSocket,
  test: (s: ArtnetSnapshot) => boolean,
): Promise<ArtnetSnapshot> {
  const message = await socket.waitFor(
    (m) => m.type === 'event' && m.topic === 'artnet' && test(m.data as ArtnetSnapshot),
  );
  return message.data as ArtnetSnapshot;
}

/** Wait until `test` holds. */
async function eventually(test: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await test()) return;
    await sleep(20);
  }
  throw new Error('condition not met in time');
}

/** What the engine was last told, across its transports. */
function told(engine: FakeEngine) {
  const entries = Object.values(engine.artnetRoutes);
  return {
    destinations: Object.fromEntries(
      entries.flatMap((e) => Object.entries(e.destinations).map(([u, d]) => [u, d.addresses])),
    ),
    remaps: entries.flatMap((e) => e.remaps.map((r) => [r.universe, r.portAddress, r.addresses])),
  };
}
const routesAre = (engine: FakeEngine, expected: ReturnType<typeof told>) =>
  eventually(() => JSON.stringify(told(engine)) === JSON.stringify(expected));

const ID_A = 'aa:bb:cc:00:00:05';
const ID_B = 'aa:bb:cc:00:00:06';

/** Wait until discovery has found `count` nodes. */
const discovered = (h: Harness, count: number) =>
  eventually(async () => (await snapshot(h)).devices.length === count);

/** Map nodes, as an Admin does: Beacon sends nothing to a node until then. */
async function mapNodes(h: Harness, ...ids: string[]) {
  for (const deviceId of ids) await h.ok('artnet.mapNode', { deviceId });
}

const polls = (fake: FakeArtnetNetwork) =>
  fake.network.sent.filter((d) => d.from === '10.0.0.2').length;

describe('Art-Net discovery', () => {
  it('runs while Art-Net output is in use, with nobody watching', async () => {
    const { fake, h, engine } = await setup([BOX_A, BOX_B]);
    await sleep(150);
    expect(polls(fake)).toBe(0);
    expect(await snapshot(h)).toMatchObject({ polling: false, routing: true, devices: [] });

    await putOutputs(h, [
      { universe: 1, outputs: [automatic] },
      { universe: 2, outputs: [automatic] },
    ]);
    // Nodes are found, but nothing is sent to them, and nothing is broadcast, until they are mapped.
    await routesAre(engine, { destinations: { 1: [], 2: [] }, remaps: [] });
    await discovered(h, 2);
    expect(await snapshot(h)).toMatchObject({ unmapped: 2 });
    await mapNodes(h, ID_A, ID_B);
    await routesAre(engine, {
      destinations: { 1: ['10.0.0.5'], 2: ['10.0.0.6'] },
      remaps: [],
    });
    const snap = await snapshot(h);
    expect(snap).toMatchObject({
      polling: true,
      targets: ['10.0.0.255'],
      universes: [1, 2],
      unmapped: 0,
    });
    expect(snap.devices[0]).toMatchObject({
      id: 'aa:bb:cc:00:00:05',
      ip: '10.0.0.5',
      shortName: 'Stage Box',
      manufacturer: 'ENTTEC',
      firmware: '1.2',
      online: true,
      excluded: false,
      mapped: true,
      receivesUnicast: true,
    });
    expect(snap.devices[0]?.ports[0]?.feeds).toEqual([{ universe: 1, via: 'auto' }]);
    expect(fake.network.sent.some((d) => d.from === '10.0.0.2' && d.to === '10.0.0.255:6454')).toBe(
      true,
    );
    // Only ArtPoll ever leaves Beacon here: nodes are never programmed.
    expect(
      fake.network.sent.filter((d) => d.from === '10.0.0.2').every((d) => d.to.endsWith(':6454')),
    ).toBe(true);
  });

  it('stops when the last Art-Net output goes, or routing is switched off', async () => {
    const { fake, h, engine } = await setup([BOX_A]);
    await putOutputs(h, [{ universe: 1, outputs: [automatic] }]);
    await discovered(h, 1);
    await mapNodes(h, ID_A);
    await routesAre(engine, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });

    await putOutputs(h, [{ universe: 1, outputs: [automatic] }], { artnetDiscovery: false });
    await routesAre(engine, { destinations: { 1: [] }, remaps: [] });
    await sleep(100);
    const count = polls(fake);
    await sleep(200);
    expect(polls(fake)).toBe(count);
    expect(await snapshot(h)).toMatchObject({ polling: false, routing: false });
  });

  it('polls while watched, without routing anything it has no output for', async () => {
    const { fake, h, engine } = await setup([BOX_A]);
    const socket = await watch(h);
    const snap = await until(socket, (s) => s.devices.length === 1);
    expect(snap.polling).toBe(true);
    // A node that is not mapped is not sent to on purpose: nothing is missing.
    expect(snap.flags).toEqual([]);
    expect(snap.unmapped).toBe(1);
    expect(told(engine)).toEqual({ destinations: {}, remaps: [] });
    socket.ws.close();
    await sleep(150);
    const count = polls(fake);
    await sleep(250);
    expect(polls(fake)).toBe(count);
  });

  it('keeps the topic and the endpoints to people who may configure outputs', async () => {
    const { h } = await setup([BOX_A]);
    const key = { deviceId: 'aa:bb:cc:00:00:05', bindIndex: 1, slot: 0 };
    for (const [method, path, body] of [
      ['GET', '/outputs/artnet/devices'],
      ['POST', '/outputs/artnet/poll'],
      ['DELETE', '/outputs/artnet/devices/aa:bb:cc:00:00:05'],
      ['POST', '/outputs/artnet/assign', { mode: 'add-output', universe: 1 }],
      ['POST', '/commands/artnet.setOverride', { ...key, universe: 3 }],
      ['POST', '/commands/artnet.clearOverride', key],
      ['POST', '/commands/artnet.mapNode', { deviceId: key.deviceId }],
      ['POST', '/commands/artnet.unmapNode', { deviceId: key.deviceId }],
    ] as const) {
      for (const cookie of [h.operator.cookie, h.programmer.cookie]) {
        const res = await api(h.server, method, v1(path), {
          cookie,
          ...(body ? { body } : {}),
        });
        expect(res.status, `${method} ${path}`).toBe(403);
      }
    }
    const url = await h.server.listen();
    const socket = await TestSocket.connect(url, { cookie: h.operator.cookie });
    const result = await socket.request({ id: 'x', type: 'subscribe', topics: ['artnet'] });
    expect(result.type).toBe('error');
  });

  it('polls on request when nobody needs it otherwise', async () => {
    const { h } = await setup([BOX_A]);
    const res = await api<ArtnetSnapshot>(h.server, 'POST', v1('/outputs/artnet/poll'), {
      cookie: h.admin.cookie,
    });
    expect(res.status).toBe(200);
    expect(res.body.devices.map((d) => d.ip)).toEqual(['10.0.0.5']);
    expect(res.body.polling).toBe(false);
  });

  it('merges the replies of a multi-bind node into one device', async () => {
    const { h } = await setup([{ ...BOX_A, outputs: [0, 1, 2, 3, 4, 5] }]);
    const socket = await watch(h);
    const snap = await until(socket, (s) => (s.devices[0]?.ports.length ?? 0) === 6);
    expect(snap.devices).toHaveLength(1);
    expect(snap.devices[0]?.bindIndexes).toEqual([1, 2]);
  });

  it('keeps sending to a mapped node that is offline, and forgets it on request', async () => {
    const { nodes, h, engine } = await setup([BOX_A, BOX_B]);
    await putOutputs(h, [
      { universe: 1, outputs: [automatic] },
      { universe: 2, outputs: [unicast('10.0.0.6')] },
    ]);
    const socket = await watch(h);
    await until(socket, (s) => s.devices.length === 2);
    await mapNodes(h, ID_A, ID_B);
    await routesAre(engine, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });

    nodes[0]!.online = false;
    const snap = await until(
      socket,
      (s) => s.devices.find((d) => d.ip === '10.0.0.5')?.online === false,
    );
    expect(snap.devices[0]?.missedPolls).toBeGreaterThanOrEqual(3);
    expect(snap.flags.find((f) => f.kind === 'node-offline')).toMatchObject({
      variant: 'auto',
      deviceId: ID_A,
    });
    // It is still sent to, at its last address: no fallback to broadcast.
    expect(told(engine)).toEqual({ destinations: { 1: ['10.0.0.5'] }, remaps: [] });

    nodes[0]!.online = true;
    await until(socket, (s) => s.devices.find((d) => d.ip === '10.0.0.5')?.online === true);
    expect(told(engine)).toEqual({ destinations: { 1: ['10.0.0.5'] }, remaps: [] });

    nodes[1]!.online = false;
    const gone = await until(
      socket,
      (s) => s.devices.find((d) => d.ip === '10.0.0.6')?.online === false,
    );
    expect(gone.flags.find((f) => f.deviceId === ID_B)).toMatchObject({
      variant: 'unicast',
      fixes: [{ kind: 'beacon-remove', address: '10.0.0.6' }],
    });
    const forgotten = await api<ArtnetSnapshot>(
      h.server,
      'DELETE',
      v1('/outputs/artnet/devices/aa%3Abb%3Acc%3A00%3A00%3A06'),
      { cookie: h.admin.cookie },
    );
    expect(forgotten.status).toBe(200);
    expect(forgotten.body.devices.map((d) => d.ip)).toEqual(['10.0.0.5']);
    expect(h.server.services.system.artnetMapped.get(ID_B)).toBeUndefined();
    const again = await api(h.server, 'DELETE', v1('/outputs/artnet/devices/nope'), {
      cookie: h.admin.cookie,
    });
    expect(again.status).toBe(404);
  });

  it('names a node in Beacon: shown instead of its own name, undoable, kept, removable', async () => {
    const { h } = await setup([BOX_A]);
    await putOutputs(h, [{ universe: 1, outputs: [automatic] }]);
    await discovered(h, 1);
    const device = async () => (await snapshot(h)).devices.find((d) => d.id === ID_A);
    expect(await device()).toMatchObject({ shortName: 'Stage Box', alias: null });
    expect(
      (await h.run('artnet.setAlias', { deviceId: 'aa:bb:cc:00:00:99', alias: 'X' })).status,
    ).toBe(404);

    await h.ok('artnet.setAlias', { deviceId: ID_A, alias: '  Stage left  ' });
    // The node's own name is still there; the alias is what Beacon calls it by.
    expect(await device()).toMatchObject({ shortName: 'Stage Box', alias: 'Stage left' });
    await h.ok('artnet.mapNode', { deviceId: ID_A });
    expect(h.server.services.system.artnetMapped.get(ID_A)).toMatchObject({
      deviceName: 'Stage left',
    });

    await h.ok('undo', {});
    await h.ok('undo', {});
    expect(await device()).toMatchObject({ alias: null });
    await h.ok('redo', {});
    await h.ok('redo', {});
    expect(await device()).toMatchObject({ alias: 'Stage left' });
    await h.ok('artnet.setAlias', { deviceId: ID_A, alias: null });
    expect(await device()).toMatchObject({ alias: null });
  });

  it('maps and unmaps nodes: undoable, audited, and reported to the status bar', async () => {
    const { h, engine } = await setup([BOX_A, { ...BOX_B, style: 1 }]);
    await putOutputs(h, [{ universe: 1, outputs: [automatic] }]);
    await discovered(h, 2);
    const stats = async () =>
      (
        await api<{ engine: Record<string, number> }>(h.server, 'GET', v1('/status'), {
          cookie: h.admin.cookie,
        })
      ).body.engine;
    // The controller is not a node to send to, so it is not "unmapped" either.
    expect(await stats()).toMatchObject({
      artnetNodesMapped: 0,
      artnetNodesOnline: 0,
      artnetNodesUnmapped: 1,
    });
    expect((await h.run('artnet.mapNode', { deviceId: ID_B })).status).toBe(409);
    expect((await h.run('artnet.mapNode', { deviceId: 'aa:bb:cc:00:00:99' })).status).toBe(404);
    expect((await h.run('artnet.unmapNode', { deviceId: ID_A })).status).toBe(404);

    expect(await h.ok('artnet.mapNode', { deviceId: ID_A })).toMatchObject({
      id: ID_A,
      deviceName: 'Stage Box',
    });
    await routesAre(engine, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });
    expect(await stats()).toMatchObject({
      artnetNodesMapped: 1,
      artnetNodesOnline: 1,
      artnetNodesUnmapped: 0,
    });

    await h.ok('undo', {});
    await routesAre(engine, { destinations: { 1: [] }, remaps: [] });
    await h.ok('redo', {});
    await routesAre(engine, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });
    await h.ok('artnet.unmapNode', { deviceId: ID_A });
    await routesAre(engine, { destinations: { 1: [] }, remaps: [] });
    // The node is still listed, and mapping it again brings the output back.
    expect((await snapshot(h)).devices.find((d) => d.id === ID_A)).toMatchObject({ mapped: false });

    for (const command of ['artnet.mapNode', 'artnet.unmapNode']) {
      const audit = await api<{ command: string }[]>(h.server, 'GET', v1('/audit'), {
        cookie: h.admin.cookie,
        query: { command },
      });
      expect(audit.body.length, command).toBeGreaterThan(0);
    }
  });

  it('keeps a mapped node across a restart, and sends to it before it answers', async () => {
    const fake = new FakeArtnetNetwork('10.0.0.2');
    onDispose(() => fake.stop());
    const node = await fake.addNode(BOX_A);
    const dataDir = makeTempDir();
    const engine = new FakeEngine();
    const first = await harness({ server: { ...options(fake, engine), dataDir } });
    await putOutputs(first, [{ universe: 1, outputs: [automatic] }]);
    await discovered(first, 1);
    await mapNodes(first, ID_A);
    await routesAre(engine, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });
    // Let the node's last ports reach the store, then stop the server and the node.
    await eventually(() => first.server.services.system.artnetMapped.get(ID_A)?.snapshot != null);
    await first.server.close();
    node.online = false;

    const restarted = new FakeEngine();
    const second = await makeServer({ ...options(fake, restarted), dataDir });
    await routesAre(restarted, { destinations: { 1: ['10.0.0.5'] }, remaps: [] });
    expect(second.services.artnetDevices.nodeStats()).toMatchObject({ mapped: 1, online: 0 });
  });
});

describe('Art-Net port overrides', () => {
  const KEY = { deviceId: 'aa:bb:cc:00:00:05', bindIndex: 1, slot: 0 };
  const OUTPUTS = [
    { universe: 1, outputs: [automatic] },
    { universe: 17, outputs: [automatic] },
  ];
  const AUTO = { destinations: { 1: ['10.0.0.5'], 17: [] }, remaps: [] };
  const OVERRIDDEN = {
    destinations: { 1: [], 17: [] },
    remaps: [[17, 0, ['10.0.0.5']]],
  };

  async function ready(nodes: FakeArtnetNodeSpec[] = [BOX_A]) {
    const s = await setup(nodes);
    await putOutputs(s.h, OUTPUTS);
    await discovered(s.h, nodes.length);
    await mapNodes(s.h, ID_A);
    await routesAre(s.engine, AUTO);
    return s;
  }

  it('re-routes a port, and is undoable and audited', async () => {
    const { h, engine } = await ready();
    const stored = await h.ok('artnet.setOverride', { ...KEY, universe: 17 });
    expect(stored).toMatchObject({
      id: 'aa:bb:cc:00:00:05/1/0',
      universe: 17,
      deviceName: 'Stage Box',
      port: 1,
    });
    await routesAre(engine, OVERRIDDEN);
    const snap = await snapshot(h);
    expect(snap.devices[0]?.ports[0]).toMatchObject({
      universe: 1,
      override: { universe: 17 },
      feeds: [{ universe: 17, via: 'override' }],
    });
    expect(snap.overrides).toMatchObject([{ universe: 17, present: true }]);

    await h.ok('undo', {});
    await routesAre(engine, AUTO);
    expect((await snapshot(h)).overrides).toEqual([]);
    await h.ok('redo', {});
    await routesAre(engine, OVERRIDDEN);

    await h.ok('artnet.clearOverride', KEY);
    await routesAre(engine, AUTO);
    await h.ok('undo', {});
    await routesAre(engine, OVERRIDDEN);

    for (const command of ['artnet.setOverride', 'artnet.clearOverride']) {
      const audit = await api<{ command: string }[]>(h.server, 'GET', v1('/audit'), {
        cookie: h.admin.cookie,
        query: { command },
      });
      expect(audit.body, command).toHaveLength(1);
    }
  });

  it('refuses what cannot work', async () => {
    const { h } = await ready([
      { ...BOX_A, outputs: [0, 0], inputs: [3] },
      { ...BOX_B, style: 1 },
    ]);
    const set = (body: object) => h.run('artnet.setOverride', { ...KEY, universe: 17, ...body });
    expect((await set({ deviceId: 'aa:bb:cc:00:00:99' })).status).toBe(404);
    expect((await set({ slot: 2 })).status).toBe(404); // an input
    expect((await set({ universe: 0 })).status).toBe(400);
    expect((await set({ universe: 32769 })).status).toBe(400);
    expect((await set({ deviceId: 'aa:bb:cc:00:00:06' })).status).toBe(409); // a controller
    expect((await set({})).status).toBe(200);
    // Both ports listen to the same address: they cannot get different universes.
    expect((await set({ slot: 1, universe: 1 })).status).toBe(409);
    expect((await set({ slot: 1 })).status).toBe(200);
    expect((await h.run('artnet.clearOverride', { ...KEY, slot: 3 })).status).toBe(404);
  });

  it('survives a change of IP address and a restart', async () => {
    const fake = new FakeArtnetNetwork('10.0.0.2');
    onDispose(() => fake.stop());
    const node = await fake.addNode(BOX_A);
    const dataDir = makeTempDir();
    const engine = new FakeEngine();
    const first = await harness({ server: { ...options(fake, engine), dataDir } });
    await putOutputs(first, OUTPUTS);
    await discovered(first, 1);
    await mapNodes(first, ID_A);
    await routesAre(engine, AUTO);
    await first.ok('artnet.setOverride', { ...KEY, universe: 17 });
    await routesAre(engine, OVERRIDDEN);
    await first.server.close();

    node.online = false;
    await fake.addNode({ ...BOX_A, address: '10.0.0.44' });
    const restarted = new FakeEngine();
    await makeServer({ ...options(fake, restarted), dataDir });
    await routesAre(restarted, {
      destinations: { 1: [], 17: [] },
      remaps: [[17, 0, ['10.0.0.44']]],
    });
  });

  it('keeps the override of a node that is away or forgotten, and lets it be cleared', async () => {
    const { nodes, h, engine } = await ready();
    await h.ok('artnet.setOverride', { ...KEY, universe: 17 });
    nodes[0]!.online = false;
    // A mapped node that is away is still sent to, so its override still applies.
    await sleep(300);
    expect(told(engine)).toEqual(OVERRIDDEN);
    // Still editable while the node is away.
    await h.ok('artnet.setOverride', { ...KEY, universe: 1 });
    await api(h.server, 'DELETE', v1(`/outputs/artnet/devices/${KEY.deviceId}`), {
      cookie: h.admin.cookie,
    });
    expect((await snapshot(h)).overrides).toMatchObject([{ universe: 1, present: false }]);
    await h.ok('artnet.clearOverride', KEY);
    expect((await snapshot(h)).overrides).toEqual([]);
  });
});

describe('Art-Net assignments', () => {
  const assign = (h: Harness, body: unknown) =>
    api<ArtnetAssignResult>(h.server, 'POST', v1('/outputs/artnet/assign'), {
      cookie: h.admin.cookie,
      body,
    });

  it('adds the Art-Net output a port is waiting for', async () => {
    const { h, engine } = await setup([BOX_A]);
    await putOutputs(h, [{ universe: 1, outputs: [automatic] }]);
    await discovered(h, 1);
    await mapNodes(h, ID_A);
    const res = await assign(h, { mode: 'add-output', universe: 5 });
    expect(res.body).toEqual({ mode: 'add-output' });
    await routesAre(engine, {
      destinations: { 1: ['10.0.0.5'], 5: ['10.0.0.5'] },
      remaps: [],
    });
    const audit = await api<{ command: string }[]>(h.server, 'GET', v1('/audit'), {
      cookie: h.admin.cookie,
      query: { command: 'outputs.artnet.assign' },
    });
    expect(audit.body).toHaveLength(1);
  });

  it('changes what Beacon sends by unicast, and stops sending on request', async () => {
    const { h } = await setup([BOX_A]);
    await putOutputs(h, [{ universe: 2, outputs: [unicast('10.0.0.9')] }]);
    const res = await assign(h, { mode: 'beacon', universe: 3, address: '10.0.0.5' });
    expect(res.body).toEqual({ mode: 'beacon' });
    await assign(h, { mode: 'beacon-remove', address: '10.0.0.9' });
    const saved = h.server.services.system.settings.outputs;
    expect(saved.universes.map((u) => u.outputs.length)).toEqual([0, 1]);
    expect(saved.universes[1]?.outputs[0]).toMatchObject({ unicastAddresses: ['10.0.0.5'] });
  });

  it('refuses unusable requests, including programming a node', async () => {
    const { h } = await setup([BOX_A]);
    expect((await assign(h, { mode: 'beacon', universe: 1, address: 'nope' })).status).toBe(400);
    const node = { mode: 'node', ...{ deviceId: 'x', bindIndex: 1, slot: 0 }, portAddress: 2 };
    expect((await assign(h, { ...node, confirm: true })).status).toBe(400);
  });
});
