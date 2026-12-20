import { createSocket, type Socket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ARTNET_OPCODE,
  ARTNET_TOD_CONTROL_COMMAND,
  ARTNET_TOD_RESPONSE,
  ArtnetRdm,
  FakeUdpNetwork,
  RDM_COMMAND_CLASS,
  RDM_PID,
  RdmError,
  SimulatedArtnetNode,
  SimulatedRdmLine,
  artnetRdmTargets,
  decodeArtNetRdmPacket,
  decodeRdmFrame,
  encodeArtRdm,
  encodeArtRdmSub,
  encodeArtTodControl,
  encodeArtTodData,
  encodeArtTodRequest,
  encodeRdmFrame,
  encodeTodDataBlocks,
  stripStartCode,
  withStartCode,
  type RdmUid,
  type SimulatedDeviceConfig,
} from '../src/index.js';
import { bytes } from './util.js';

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function devices(count: number, manufacturerId = 0x7a70): SimulatedDeviceConfig[] {
  return Array.from({ length: count }, (_, i) => ({
    uid: `${manufacturerId.toString(16)}:${(i + 1).toString(16).padStart(8, '0')}`,
    label: `Fixture ${i + 1}`,
    startAddress: 1 + i * 10,
  }));
}

describe('Art-Net RDM packets', () => {
  it('encodes ArtTodRequest byte for byte', () => {
    const packet = encodeArtTodRequest({ portAddresses: [0x0102, 0x0103] });
    expect(packet).toEqual(
      bytes(
        [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00], // "Art-Net\0"
        [0x00, 0x80], // OpCode 0x8000, little-endian
        [0x00, 0x0e], // ProtVer 14
        [0, 0], // Filler1, Filler2
        [0, 0, 0, 0, 0, 0, 0], // Spare1..7
        [0x01], // Net
        [0x00], // Command: TodFull
        [2], // AddCount
        [0x02, 0x03], // Address[]
      ),
    );
    expect(decodeArtNetRdmPacket(packet)).toEqual({
      type: 'todRequest',
      protocolVersion: 14,
      net: 1,
      command: 0,
      portAddresses: [0x0102, 0x0103],
    });
  });

  it('rejects ArtTodRequest port-addresses on different nets or in the wrong number', () => {
    expect(() => encodeArtTodRequest({ portAddresses: [0x0001, 0x0101] })).toThrow(RangeError);
    expect(() => encodeArtTodRequest({ portAddresses: [] })).toThrow(RangeError);
    expect(() =>
      encodeArtTodRequest({ portAddresses: Array.from({ length: 33 }, () => 1) }),
    ).toThrow(RangeError);
  });

  it('encodes ArtTodControl with the flush command', () => {
    const packet = encodeArtTodControl({ portAddress: 0x0305 });
    expect(packet.readUInt16LE(8)).toBe(ARTNET_OPCODE.todControl);
    expect(packet.length).toBe(24);
    expect([packet[21], packet[22], packet[23]]).toEqual([3, ARTNET_TOD_CONTROL_COMMAND.flush, 5]);
    expect(decodeArtNetRdmPacket(packet)).toMatchObject({
      type: 'todControl',
      portAddress: 0x0305,
      command: 1,
    });
  });

  it('encodes ArtTodData and round-trips UIDs', () => {
    const uids = ['7a70:00000001', '7fff:fffffffe', '0000:00000001'];
    const packet = encodeArtTodData({ portAddress: 0x0012, uids, uidTotal: 5, blockCount: 1 });
    expect(packet.length).toBe(28 + 18);
    expect(packet.readUInt16LE(8)).toBe(0x8100);
    expect(packet[12]).toBe(1); // RdmVer
    expect(packet.readUInt16BE(24)).toBe(5); // UidTotal
    expect(packet[26]).toBe(1); // BlockCount
    expect(packet[27]).toBe(3); // UidCount
    expect([...packet.subarray(28, 34)]).toEqual([0x7a, 0x70, 0, 0, 0, 1]);
    expect(decodeArtNetRdmPacket(packet)).toMatchObject({
      type: 'todData',
      portAddress: 0x0012,
      uidTotal: 5,
      blockCount: 1,
      commandResponse: ARTNET_TOD_RESPONSE.todFull,
      uids,
    });
  });

  it('splits a TOD into blocks of at most 200 UIDs', () => {
    const uids: RdmUid[] = Array.from(
      { length: 450 },
      (_, i) => `7a70:${i.toString(16).padStart(8, '0')}`,
    );
    const packets = encodeTodDataBlocks({ portAddress: 0, uids });
    expect(packets).toHaveLength(3);
    const decoded = packets.map((p) => decodeArtNetRdmPacket(p));
    expect(decoded.map((d) => (d?.type === 'todData' ? d.uids.length : -1))).toEqual([
      200, 200, 50,
    ]);
    expect(decoded.map((d) => (d?.type === 'todData' ? d.blockCount : -1))).toEqual([0, 1, 2]);
    expect(encodeTodDataBlocks({ portAddress: 0, uids: [] })).toHaveLength(1);
    expect(() => encodeArtTodData({ portAddress: 0, uids, uidTotal: 450 })).toThrow(RangeError);
  });

  it('carries ArtRdm without the start code', () => {
    const frame = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      commandClass: RDM_COMMAND_CLASS.get,
      pid: RDM_PID.deviceInfo,
    });
    const packet = encodeArtRdm({ portAddress: 0x0102, payload: stripStartCode(frame) });
    expect(packet.readUInt16LE(8)).toBe(0x8300);
    expect(packet[12]).toBe(1);
    expect([packet[21], packet[23]]).toEqual([1, 2]);
    expect(packet[24]).toBe(0x01); // sub start code, not 0xCC
    const decoded = decodeArtNetRdmPacket(packet);
    expect(decoded?.type).toBe('rdm');
    if (decoded?.type !== 'rdm') return;
    expect(decoded.portAddress).toBe(0x0102);
    expect(withStartCode(decoded.payload)).toEqual(frame);
    expect(decodeRdmFrame(decoded.payload, { startCode: false }).ok).toBe(true);
  });

  it('encodes and decodes ArtRdmSub', () => {
    const packet = encodeArtRdmSub({
      uid: '7a70:00000001',
      commandClass: RDM_COMMAND_CLASS.set,
      pid: 0x8001,
      subDevice: 3,
      subCount: 2,
      values: [0x1234, 0xffff],
    });
    expect(decodeArtNetRdmPacket(packet)).toEqual({
      type: 'rdmSub',
      protocolVersion: 14,
      rdmVersion: 1,
      uid: '7a70:00000001',
      commandClass: 0x30,
      pid: 0x8001,
      subDevice: 3,
      subCount: 2,
      values: [0x1234, 0xffff],
    });
  });

  it('ignores foreign and malformed packets', () => {
    expect(decodeArtNetRdmPacket(Buffer.from('not art-net at all'))).toBeNull();
    const dmx = Buffer.alloc(20);
    dmx.set([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00, 0x00, 0x50, 0, 14]);
    expect(decodeArtNetRdmPacket(dmx)).toBeNull();
    const truncated = encodeArtTodData({ portAddress: 0, uids: ['7a70:00000001'], uidTotal: 1 });
    expect(decodeArtNetRdmPacket(truncated.subarray(0, 30))).toBeNull();
    const oldVersion = encodeArtTodControl({ portAddress: 0 });
    oldVersion.writeUInt16BE(13, 10);
    expect(decodeArtNetRdmPacket(oldVersion)).toBeNull();
  });

  it('lists RDM targets from polled nodes', () => {
    expect(
      artnetRdmTargets([
        { sourceAddress: '10.0.0.5', outputPortAddresses: [0, 1, 1] },
        { sourceAddress: '10.0.0.6', outputPortAddresses: [] },
      ]),
    ).toEqual([
      { node: '10.0.0.5', portAddress: 0 },
      { node: '10.0.0.5', portAddress: 1 },
    ]);
  });
});

interface Rig {
  network: FakeUdpNetwork;
  node: SimulatedArtnetNode;
  line: SimulatedRdmLine;
  artnet: ArtnetRdm;
}

async function rig(
  configs: SimulatedDeviceConfig[],
  nodeOptions: Partial<ConstructorParameters<typeof SimulatedArtnetNode>[1]> = {},
  artnetOptions: ConstructorParameters<typeof ArtnetRdm>[0] = {},
): Promise<Rig> {
  const network = new FakeUdpNetwork();
  const line = new SimulatedRdmLine(configs);
  const node = new SimulatedArtnetNode(network, {
    address: '10.0.0.5',
    ports: { 1: line },
    ...nodeOptions,
  });
  await node.start();
  const artnet = new ArtnetRdm({
    createSocket: () => network.createSocket('10.0.0.2'),
    requestTimeoutMs: 200,
    todTimeoutMs: 300,
    discoveryTimeoutMs: 2000,
    ...artnetOptions,
  });
  await artnet.open();
  closers.push(async () => {
    await artnet.close();
    await node.stop();
  });
  return { network, node, line, artnet };
}

describe('ArtnetRdm TOD', () => {
  it('reads a TOD from the node', async () => {
    const { artnet } = await rig(devices(3));
    expect(await artnet.requestTod('10.0.0.5', 1)).toEqual([
      '7a70:00000001',
      '7a70:00000002',
      '7a70:00000003',
    ]);
    expect(artnet.tod('10.0.0.5', 1)).toHaveLength(3);
  });

  it('reassembles a multi-packet TOD, whatever the arrival order', async () => {
    const { artnet, node, network } = await rig(devices(10), { uidsPerPacket: 3 });
    const events: RdmUid[][] = [];
    artnet.onTod((e) => events.push(e.uids));
    const tod = await artnet.requestTod('10.0.0.5', 1);
    expect(tod).toHaveLength(10);
    expect(tod).toEqual(node.tod(1));
    expect(events).toHaveLength(1);
    // 10 UIDs in blocks of 3: four ArtTodData packets.
    const todPackets = network.sent.filter(
      (d) => d.from === '10.0.0.5' && d.data.readUInt16LE(8) === 0x8100,
    );
    expect(todPackets.map((p) => p.data[26])).toEqual([0, 1, 2, 3]);

    // Out-of-order delivery of the same blocks (injected straight at the controller socket).
    const injector = network.createSocket('10.0.0.5');
    await injector.bind(7000);
    const blocks = encodeTodDataBlocks({
      portAddress: 1,
      uids: ['7b00:00000001', '7b00:00000002', '7b00:00000003', '7b00:00000004', '7b00:00000005'],
      uidsPerPacket: 2,
    });
    const wait = new Promise<RdmUid[]>((resolve) => {
      const off = artnet.onTod((e) => {
        off();
        resolve(e.uids);
      });
    });
    for (const i of [2, 0, 1]) await injector.send(blocks[i] ?? Buffer.alloc(0), 6454, '10.0.0.2');
    expect(await wait).toHaveLength(5);
    expect(artnet.tod('10.0.0.5', 1)).toEqual([
      '7b00:00000001',
      '7b00:00000002',
      '7b00:00000003',
      '7b00:00000004',
      '7b00:00000005',
    ]);
  });

  it('does not complete a TOD while blocks are missing', async () => {
    const { artnet, network } = await rig(devices(2), { discoverOnStart: false });
    const injector = network.createSocket('10.0.0.5');
    await injector.bind(7001);
    const blocks = encodeTodDataBlocks({
      portAddress: 1,
      uids: ['7b00:00000001', '7b00:00000002', '7b00:00000003'],
      uidsPerPacket: 1,
    });
    // Node answers requests normally; we only watch what the injected partial TOD does.
    await injector.send(blocks[0] ?? Buffer.alloc(0), 6454, '10.0.0.2');
    await injector.send(blocks[2] ?? Buffer.alloc(0), 6454, '10.0.0.2');
    await new Promise((r) => setTimeout(r, 20));
    expect(artnet.tod('10.0.0.5', 1)).toBeUndefined();
  });

  it('merges the TODs of several ports that share a port-address', async () => {
    // The node's own port 1 answers with an empty table; port 2 (same port-address) has the devices.
    const { artnet, network } = await rig(devices(0), {}, { todTimeoutMs: 1000 });
    const injector = network.createSocket('10.0.0.5');
    await injector.bind(7002);
    const populated = encodeTodDataBlocks({
      portAddress: 1,
      uids: ['7b00:00000001', '7b00:00000002'],
      port: 2,
      bindIndex: 2,
    });
    const wait = artnet.requestTod('10.0.0.5', 1);
    for (const p of populated) await injector.send(p, 6454, '10.0.0.2');
    expect(await wait).toEqual(['7b00:00000001', '7b00:00000002']);
    expect(artnet.tod('10.0.0.5', 1)).toHaveLength(2);
  });

  it('times out when the node never answers', async () => {
    const { artnet } = await rig(devices(1), {}, { todTimeoutMs: 40 });
    await expect(artnet.requestTod('10.0.0.99', 1)).rejects.toBeInstanceOf(RdmError);
  });

  it('flush starts a new discovery and returns the new TOD', async () => {
    const { artnet, line, node } = await rig(devices(2));
    expect(await artnet.requestTod('10.0.0.5', 1)).toHaveLength(2);
    line.addDevice({ uid: '7a70:00000077' });
    // Without a flush the node still reports its old table.
    expect(await artnet.requestTod('10.0.0.5', 1)).toHaveLength(2);
    const tod = await artnet.flushTod('10.0.0.5', 1);
    expect(tod).toContain('7a70:00000077');
    expect(tod).toHaveLength(3);
    expect(node.received['todControl']).toBe(1);
  });

  it('waits through "TOD not available" while the node discovers', async () => {
    const { artnet, line } = await rig(devices(1), { nakWhileDiscovering: true });
    line.addDevice({ uid: '7a70:00000005' });
    expect(await artnet.flushTod('10.0.0.5', 1)).toHaveLength(2);
  });
});

describe('ArtnetRdm controller over ArtRdm', () => {
  it('discovers via the TOD and describes the devices', async () => {
    const { artnet, line } = await rig(devices(4));
    const controller = artnet.controller('10.0.0.5', 1, { sleep: () => Promise.resolve() });
    expect(artnet.controller('10.0.0.5', 1)).toBe(controller);
    const report = await controller.discover();
    expect(report.added).toHaveLength(4);
    expect(report.errors).toEqual([]);
    expect(controller.device('7a70:00000002')).toMatchObject({
      label: 'Fixture 2',
      startAddress: 11,
      manufacturer: 'Beacon Sim',
    });
    expect(line.stats.branches).toBeGreaterThan(0); // the node's own discovery at start-up
  });

  it('first discovery flushes when the node has an empty TOD, later ones just read it', async () => {
    const { artnet, node, line } = await rig(devices(2), { discoverOnStart: false });
    const controller = artnet.controller('10.0.0.5', 1);
    const first = await controller.discover();
    expect(first.added).toHaveLength(2);
    expect(node.received['todControl']).toBe(1);

    line.addDevice({ uid: '7a70:00000042' });
    const second = await controller.discover();
    expect(second.added).toEqual([]); // node's table is unchanged until a flush
    expect(node.received['todControl']).toBe(1);
    const third = await controller.discover({ full: true });
    expect(third.added).toEqual(['7a70:00000042']);
    expect(node.received['todControl']).toBe(2);
  });

  it('identifies and re-addresses a fixture and reads the new address back', async () => {
    const { artnet, line } = await rig(devices(2));
    const controller = artnet.controller('10.0.0.5', 1);
    await controller.discover();

    await controller.identify('7a70:00000001', true);
    expect(line.device('7a70:00000001')?.identifying).toBe(true);

    expect(await controller.setStartAddress('7a70:00000001', 301)).toBe(301);
    expect(line.device('7a70:00000001')?.startAddress).toBe(301);
    expect((await controller.getDeviceInfo('7a70:00000001')).startAddress).toBe(301);
    expect(await controller.setLabel('7a70:00000002', 'Stage left')).toBe('Stage left');
  });

  it('sends no reply wait for broadcast requests', async () => {
    const { artnet, line } = await rig(devices(2));
    const controller = artnet.controller('10.0.0.5', 1);
    await controller.identify('ffff:ffffffff', true);
    await new Promise((r) => setTimeout(r, 10));
    expect(line.devices.every((d) => d.identifying)).toBe(true);
  });

  it('times out per request when a device does not answer, and retries', async () => {
    const { artnet, line } = await rig(devices(1), {}, { requestTimeoutMs: 40 });
    const controller = artnet.controller('10.0.0.5', 1, { retries: 2 });
    line.dropNext(2);
    expect(await controller.getLampHours('7a70:00000001')).toBe(0);
    line.dropNext(3);
    await expect(controller.getLampHours('7a70:00000001')).rejects.toThrow(/No response/);
  });

  it('ignores ArtRdm replies from other nodes, ports or transactions', async () => {
    const { artnet, network } = await rig(devices(1), {}, { requestTimeoutMs: 60 });
    const link = artnet.link('10.0.0.5', 1);
    const request = encodeRdmFrame({
      destination: '7a70:00000001',
      source: '7ff0:00beac01',
      transactionNumber: 9,
      commandClass: RDM_COMMAND_CLASS.get,
      pid: RDM_PID.lampHours,
    });
    // A spoofed reply with the wrong transaction number, from the right node.
    const spoof = network.createSocket('10.0.0.5');
    await spoof.bind(7002);
    const wrongTn = encodeRdmFrame({
      destination: '7ff0:00beac01',
      source: '7a70:00000001',
      transactionNumber: 10,
      portIdOrResponseType: 0,
      commandClass: RDM_COMMAND_CLASS.getResponse,
      pid: RDM_PID.lampHours,
      data: Uint8Array.of(0, 0, 0, 99),
    });
    await spoof.send(
      encodeArtRdm({ portAddress: 1, payload: stripStartCode(wrongTn) }),
      6454,
      '10.0.0.2',
    );
    const reply = await link.request(request);
    const decoded = reply ? decodeRdmFrame(reply) : null;
    expect(decoded?.ok).toBe(true);
    if (decoded?.ok) expect([...decoded.frame.data]).toEqual([0, 0, 0, 0]); // the real answer
  });

  it('rejects non-RDM input on the link and reports a closed instance', async () => {
    const { artnet } = await rig(devices(1));
    const link = artnet.link('10.0.0.5', 1);
    await expect(link.request(Uint8Array.of(1, 2, 3))).rejects.toBeInstanceOf(RdmError);
    expect(await link.discoveryBranch(new Uint8Array(0))).toBeNull();
    await artnet.close();
    await expect(artnet.requestTod('10.0.0.5', 1)).rejects.toBeInstanceOf(RdmError);
  });
});

describe('ArtnetRdm over real UDP sockets', () => {
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const s of sockets.splice(0)) s.close();
  });

  it('exchanges ArtTodRequest/ArtTodData and ArtRdm with a node on loopback', async () => {
    const line = new SimulatedRdmLine(devices(2));
    // The simulated node logic is reused; only the transport differs: a raw dgram socket.
    const nodeSocket = createSocket('udp4');
    sockets.push(nodeSocket);
    await new Promise<void>((resolve) => nodeSocket.bind(0, '127.0.0.1', resolve));
    const nodePort = nodeSocket.address().port;
    const { runRdmDiscovery } = await import('../src/index.js');
    const tod = (await runRdmDiscovery({ link: line })).uids;
    nodeSocket.on('message', (msg, rinfo) => {
      const packet = decodeArtNetRdmPacket(msg);
      if (packet?.type === 'todRequest') {
        for (const p of encodeTodDataBlocks({ portAddress: 0, uids: tod, uidsPerPacket: 1 })) {
          nodeSocket.send(p, rinfo.port, rinfo.address);
        }
      } else if (packet?.type === 'rdm') {
        const reply = line.requestSync(withStartCode(packet.payload));
        if (reply) {
          nodeSocket.send(
            encodeArtRdm({ portAddress: 0, payload: stripStartCode(reply) }),
            rinfo.port,
            rinfo.address,
          );
        }
      }
    });

    const artnet = new ArtnetRdm({
      interfaceAddress: '127.0.0.1',
      localPort: 0,
      port: nodePort,
      requestTimeoutMs: 500,
      todTimeoutMs: 1000,
    });
    await artnet.open();
    closers.push(() => artnet.close());
    expect(await artnet.requestTod('127.0.0.1', 0)).toEqual(tod);
    const controller = artnet.controller('127.0.0.1', 0);
    await controller.identify('7a70:00000002', true);
    expect(line.device('7a70:00000002')?.identifying).toBe(true);
    expect(await controller.setStartAddress('7a70:00000001', 44)).toBe(44);
  });
});
