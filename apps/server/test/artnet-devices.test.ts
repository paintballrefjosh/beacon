import { outputConfigSchema } from '@beacon/core';
import type { ArtnetAssignResult, ArtnetSnapshot, OutputConfig } from '@beacon/core';
import type { Ipv4Interface } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeArtnetNetwork } from '../src/hardware/fake-artnet.js';
import type { FakeArtnetNode, FakeArtnetNodeSpec } from '../src/hardware/fake-artnet.js';
import { api, disposeAll, onDispose, v1 } from './helpers.js';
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

const FAST = { pollIntervalMs: 60, settleMs: 150, verifyMs: 600, offlineAfterMissedPolls: 3 };

/** A server whose Art-Net socket is a fake network with the given nodes on it. */
async function setup(nodes: FakeArtnetNodeSpec[]) {
  const fake = new FakeArtnetNetwork('10.0.0.2');
  onDispose(() => fake.stop());
  const started: FakeArtnetNode[] = [];
  for (const spec of nodes) started.push(await fake.addNode(spec));
  const h = await harness({
    server: {
      network: { listInterfaces: () => [LAN], discoverArtNetNodes: () => Promise.resolve([]) },
      hardware: { artnetSocket: fake.createSocket, artnetDevices: FAST },
    },
  });
  return { fake, nodes: started, h };
}

const BOX_A: FakeArtnetNodeSpec = {
  address: '10.0.0.5',
  mac: 'aa:bb:cc:00:00:05',
  shortName: 'Stage Box',
  longName: 'Stage left DMX box',
  estaManufacturer: 0x454e,
  remoteConfig: 'network',
  outputs: [0, 4],
};
const BOX_B: FakeArtnetNodeSpec = {
  address: '10.0.0.6',
  mac: 'aa:bb:cc:00:00:06',
  shortName: 'FOH Box',
  remoteConfig: 'panel',
  outputs: [1],
};

async function putOutputs(h: Harness, universes: unknown[]): Promise<OutputConfig> {
  const res = await api<OutputConfig>(h.server, 'PUT', v1('/outputs'), {
    cookie: h.admin.cookie,
    body: outputConfigSchema.parse({ universes }),
  });
  expect(res.status).toBe(200);
  return res.body;
}

const snapshot = (h: Harness) =>
  api<ArtnetSnapshot>(h.server, 'GET', v1('/outputs/artnet/devices'), { cookie: h.admin.cookie });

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

describe('Art-Net device discovery', () => {
  it('sends nothing until a client watches, then polls and pushes the device list', async () => {
    const { fake, h } = await setup([BOX_A, BOX_B]);
    await putOutputs(h, [
      { universe: 1, outputs: [unicast('10.0.0.5')] },
      { universe: 2, outputs: [unicast('10.0.0.6')] },
    ]);
    await sleep(200);
    expect(fake.network.sent.filter((d) => d.from === '10.0.0.2')).toEqual([]);
    expect((await snapshot(h)).body).toMatchObject({ polling: false, devices: [] });

    const socket = await watch(h);
    const snap = await until(socket, (s) => s.devices.length === 2);
    expect(snap.polling).toBe(true);
    expect(snap.targets).toEqual(['10.0.0.255']);
    const [a, b] = snap.devices;
    expect(a).toMatchObject({
      id: 'aa:bb:cc:00:00:05',
      ip: '10.0.0.5',
      shortName: 'Stage Box',
      longName: 'Stage left DMX box',
      manufacturer: 'ENTTEC',
      firmware: '1.2',
      online: true,
      remoteConfig: 'network',
      configuredInBeacon: true,
    });
    expect(a?.ports.map((p) => [p.number, p.direction, p.portAddress, p.address])).toEqual([
      [1, 'output', 0, '0:0:0'],
      [2, 'output', 4, '0:0:4'],
    ]);
    // Universe 1 is sent to port 1 by unicast; nothing sends universe 5 to port 2.
    expect(a?.ports[0]?.feeds).toEqual([{ universe: 1, via: 'unicast' }]);
    expect(a?.ports[1]?.feeds).toEqual([]);
    expect(b).toMatchObject({ remoteConfig: 'panel', ip: '10.0.0.6' });
    // Universe 2 is Port-Address 1, which is what this node's port listens to.
    expect(b?.ports[0]?.feeds).toEqual([{ universe: 2, via: 'unicast' }]);
    // Beacon sent ArtPoll to the broadcast address, from the controller.
    expect(fake.network.sent.some((d) => d.from === '10.0.0.2' && d.to === '10.0.0.255:6454')).toBe(
      true,
    );
  });

  it('stops polling when the last watcher leaves', async () => {
    const { fake, h } = await setup([BOX_A]);
    const socket = await watch(h);
    await until(socket, (s) => s.devices.length === 1);
    socket.ws.close();
    await sleep(150);
    const count = fake.network.sent.length;
    await sleep(250);
    expect(fake.network.sent.length).toBe(count);
  });

  it('keeps the topic and the endpoints to people who may configure outputs', async () => {
    const { h } = await setup([BOX_A]);
    for (const [method, path, body] of [
      ['GET', '/outputs/artnet/devices'],
      ['POST', '/outputs/artnet/poll'],
      ['DELETE', '/outputs/artnet/devices/aa:bb:cc:00:00:05'],
      ['POST', '/outputs/artnet/assign', { mode: 'beacon', universe: 1, address: '10.0.0.5' }],
    ] as const) {
      const res = await api(h.server, method, v1(path), {
        cookie: h.operator.cookie,
        ...(body ? { body } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    const url = await h.server.listen();
    const socket = await TestSocket.connect(url, { cookie: h.operator.cookie });
    const result = await socket.request({ id: 'x', type: 'subscribe', topics: ['artnet'] });
    expect(result.type).toBe('error');
  });

  it('polls on request when nobody watches', async () => {
    const { h } = await setup([BOX_A]);
    const res = await api<ArtnetSnapshot>(h.server, 'POST', v1('/outputs/artnet/poll'), {
      cookie: h.admin.cookie,
    });
    expect(res.status).toBe(200);
    expect(res.body.devices.map((d) => d.ip)).toEqual(['10.0.0.5']);
    expect(res.body.polling).toBe(false);
  });

  it('merges the replies of a multi-bind node into one device', async () => {
    const { h } = await setup([{ ...BOX_A, outputs: [0, 1, 2, 3, 4, 5], shortName: 'Six Port' }]);
    const socket = await watch(h);
    const snap = await until(socket, (s) => (s.devices[0]?.ports.length ?? 0) === 6);
    expect(snap.devices).toHaveLength(1);
    expect(snap.devices[0]?.bindIndexes).toEqual([1, 2]);
    expect(snap.devices[0]?.ports.map((p) => [p.bindIndex, p.slot, p.number])).toEqual([
      [1, 0, 1],
      [1, 1, 2],
      [1, 2, 3],
      [1, 3, 4],
      [2, 0, 5],
      [2, 1, 6],
    ]);
  });

  it('marks a node offline after missed polls and forgets it on request', async () => {
    const { nodes, h } = await setup([BOX_A, BOX_B]);
    await putOutputs(h, [{ universe: 1, outputs: [unicast('10.0.0.5')] }]);
    const socket = await watch(h);
    await until(socket, (s) => s.devices.length === 2);

    nodes[0]!.online = false;
    const snap = await until(
      socket,
      (s) => s.devices.find((d) => d.ip === '10.0.0.5')?.online === false,
    );
    const gone = snap.devices.find((d) => d.ip === '10.0.0.5');
    expect(gone?.missedPolls).toBeGreaterThanOrEqual(3);
    const flag = snap.flags.find((f) => f.kind === 'node-offline');
    expect(flag).toMatchObject({
      deviceId: 'aa:bb:cc:00:00:05',
      message: 'Stage Box (10.0.0.5) is offline; Beacon sends universe 1 to it',
      fixes: [{ kind: 'beacon-remove', address: '10.0.0.5' }],
    });

    // It comes back when it answers again.
    nodes[0]!.online = true;
    await until(socket, (s) => s.devices.find((d) => d.ip === '10.0.0.5')?.online === true);

    nodes[1]!.online = false;
    await until(socket, (s) => s.devices.find((d) => d.ip === '10.0.0.6')?.online === false);
    const forgotten = await api<ArtnetSnapshot>(
      h.server,
      'DELETE',
      v1('/outputs/artnet/devices/aa%3Abb%3Acc%3A00%3A00%3A06'),
      { cookie: h.admin.cookie },
    );
    expect(forgotten.status).toBe(200);
    expect(forgotten.body.devices.map((d) => d.ip)).toEqual(['10.0.0.5']);
    const again = await api(h.server, 'DELETE', v1('/outputs/artnet/devices/nope'), {
      cookie: h.admin.cookie,
    });
    expect(again.status).toBe(404);
  });
});

describe('Art-Net assignments', () => {
  const assign = (h: Harness, body: unknown) =>
    api<ArtnetAssignResult>(h.server, 'POST', v1('/outputs/artnet/assign'), {
      cookie: h.admin.cookie,
      body,
    });

  it('flags a mismatch and fixes it from Beacon: universe -> node IP, unicast', async () => {
    const { h } = await setup([BOX_A]);
    // Port 2 listens to universe 5; Beacon sends universe 3 to the node.
    await putOutputs(h, [
      { universe: 1, outputs: [unicast('10.0.0.5')] },
      { universe: 3, outputs: [unicast('10.0.0.5')] },
    ]);
    const socket = await watch(h);
    const snap = await until(socket, (s) => s.flags.length > 0);
    const flag = snap.flags[0];
    expect(flag).toMatchObject({
      kind: 'universe-mismatch',
      message: 'Port 2 is set to universe 5 on the device; Beacon sends universe 3 to it',
    });
    const fix = flag?.fixes.find((f) => f.kind === 'beacon-send');
    // Beacon keeps universe 3 and sends it as the Port-Address the port listens to (0:0:4).
    expect(fix).toEqual({
      kind: 'beacon-send',
      universe: 3,
      address: '10.0.0.5',
      portAddress: 4,
    });

    const res = await assign(h, { mode: 'beacon', ...fix, kind: undefined });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'beacon', verified: null });
    const saved = h.server.services.system.settings.outputs;
    expect(saved.universes.map((u) => [u.universe, u.outputs.length])).toEqual([
      [1, 1],
      [3, 1],
    ]);
    expect(saved.universes[1]?.outputs[0]).toMatchObject({
      protocol: 'artnet',
      unicastAddresses: ['10.0.0.5'],
      portAddress: 4,
    });
    // The new configuration clears the flag and the snapshot arrives without a poll.
    const clean = await until(socket, (s) => s.flags.length === 0 && s.devices.length === 1);
    expect(clean.devices[0]?.ports[1]?.feeds).toEqual([{ universe: 3, via: 'unicast' }]);

    const audit = await api<{ command: string }[]>(h.server, 'GET', v1('/audit'), {
      cookie: h.admin.cookie,
      query: { command: 'outputs.artnet.assign' },
    });
    expect(audit.body).toHaveLength(1);
  });

  it('programs the node with ArtAddress after confirmation, and checks the node took it', async () => {
    const { nodes, h } = await setup([BOX_A]);
    await putOutputs(h, [
      { universe: 1, outputs: [unicast('10.0.0.5')] },
      { universe: 3, outputs: [unicast('10.0.0.5')] },
    ]);
    const socket = await watch(h);
    const snap = await until(socket, (s) => s.flags.length > 0);
    const fix = snap.flags[0]?.fixes.find((f) => f.kind === 'node-program');
    expect(fix).toMatchObject({ portAddress: 2, universe: 3, slot: 1, bindIndex: 1 });

    // Not without the confirmation.
    const unconfirmed = await assign(h, {
      mode: 'node',
      deviceId: 'aa:bb:cc:00:00:05',
      bindIndex: 1,
      slot: 1,
      portAddress: 2,
    });
    expect(unconfirmed.status).toBe(400);
    const falsy = await assign(h, {
      mode: 'node',
      deviceId: 'aa:bb:cc:00:00:05',
      bindIndex: 1,
      slot: 1,
      portAddress: 2,
      confirm: false,
    });
    expect(falsy.status).toBe(400);
    expect(nodes[0]?.addressed).toEqual([]);

    const res = await assign(h, {
      mode: 'node',
      deviceId: 'aa:bb:cc:00:00:05',
      bindIndex: 1,
      slot: 1,
      portAddress: 2,
      confirm: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'node', verified: true });
    // One ArtAddress: port 2 of bind 1 to universe nibble 2; net and sub-net untouched.
    expect(nodes[0]?.addressed).toHaveLength(1);
    expect(nodes[0]?.addressed[0]).toMatchObject({
      bindIndex: 1,
      netSwitch: 0x7f,
      subSwitch: 0x7f,
      swOut: [0x7f, 0x82, 0x7f, 0x7f],
    });
    expect(nodes[0]?.outputAddress(1)).toBe(2);
    await until(socket, (s) => s.flags.length === 0 && s.devices[0]?.ports[1]?.portAddress === 2);

    const audit = await api<{ command: string }[]>(h.server, 'GET', v1('/audit'), {
      cookie: h.admin.cookie,
      query: { command: 'outputs.artnet.assign' },
    });
    expect(audit.body).toHaveLength(1);
  });

  it('reports a node that ignores ArtAddress as not verified', async () => {
    const { h } = await setup([{ ...BOX_A, ignoresAddress: true }]);
    const socket = await watch(h);
    await until(socket, (s) => s.devices.length === 1);
    const res = await assign(h, {
      mode: 'node',
      deviceId: 'aa:bb:cc:00:00:05',
      bindIndex: 1,
      slot: 1,
      portAddress: 2,
      confirm: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ mode: 'node', verified: false });
  });

  it('refuses to program a node that is set on the device, one that is offline, and unknown ones', async () => {
    const { nodes, h } = await setup([BOX_A, BOX_B]);
    const socket = await watch(h);
    await until(socket, (s) => s.devices.length === 2);
    const node = (id: string, over: object = {}) => ({
      mode: 'node',
      deviceId: id,
      bindIndex: 1,
      slot: 0,
      portAddress: 7,
      confirm: true,
      ...over,
    });
    const panel = await assign(h, node('aa:bb:cc:00:00:06'));
    expect(panel.status).toBe(409);
    expect(nodes[1]?.addressed).toEqual([]); // nothing was sent
    expect((await assign(h, node('aa:bb:cc:00:00:99'))).status).toBe(404);
    expect((await assign(h, node('aa:bb:cc:00:00:05', { slot: 3 }))).status).toBe(404);

    nodes[0]!.online = false;
    await until(socket, (s) => s.devices.find((d) => d.ip === '10.0.0.5')?.online === false);
    expect((await assign(h, node('aa:bb:cc:00:00:05'))).status).toBe(409);
    expect(nodes[0]?.addressed).toEqual([]);
  });

  it('stops sending to an address on request', async () => {
    const { h } = await setup([BOX_A]);
    await putOutputs(h, [
      { universe: 1, outputs: [unicast('10.0.0.5')] },
      { universe: 2, outputs: [unicast('10.0.0.5', '10.0.0.9')] },
    ]);
    const res = await assign(h, { mode: 'beacon-remove', address: '10.0.0.5' });
    expect(res.body).toEqual({ mode: 'beacon-remove', verified: null });
    const saved = h.server.services.system.settings.outputs;
    expect(saved.universes.map((u) => u.outputs.length)).toEqual([0, 1]);
    expect(saved.universes[1]?.outputs[0]).toMatchObject({ unicastAddresses: ['10.0.0.9'] });
  });

  it('rejects an assignment that makes an unusable configuration', async () => {
    const { h } = await setup([BOX_A]);
    const res = await assign(h, { mode: 'beacon', universe: 1, address: 'not-an-ip' });
    expect(res.status).toBe(400);
  });
});
