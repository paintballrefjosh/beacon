import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import type { OutputConfig } from '@beacon/core';
import { SacnReceiver, decodeArtNetPacket } from '@beacon/protocols';
import type { SacnDataPacket } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { RealEngine } from '../src/engine/real-engine.js';
import { api, disposeAll, makeServer, onDispose, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';

/**
 * Milestone 1 exit test (SPEC §16): set a channel through the API and see it arrive on the
 * network, using the REAL engine (worker thread, shared-memory universes, sACN and Art-Net
 * transports). Everything stays on 127.0.0.1 with unicast outputs on ephemeral ports.
 */

afterEach(disposeAll);

const WAIT_MS = 8000;

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** An sACN receiver on an ephemeral loopback port that remembers the latest packet per universe. */
class SacnProbe {
  readonly latest = new Map<number, SacnDataPacket>();
  terminated = false;
  count = 0;
  private constructor(readonly receiver: SacnReceiver) {
    receiver.on('data', (packet) => {
      this.count++;
      if (packet.terminated) this.terminated = true;
      else this.latest.set(packet.universe, packet);
    });
  }
  static async open(): Promise<SacnProbe> {
    const receiver = new SacnReceiver({ port: 0, bindAddress: '127.0.0.1' });
    await receiver.open();
    const probe = new SacnProbe(receiver);
    onDispose(() => receiver.close());
    return probe;
  }
  get port(): number {
    return this.receiver.port;
  }
  slot(universe: number, slot: number): number | undefined {
    return this.latest.get(universe)?.data[slot - 1];
  }
}

class ArtNetProbe {
  readonly latest = new Map<number, Uint8Array>();
  private constructor(readonly socket: Socket) {
    socket.on('message', (msg) => {
      const packet = decodeArtNetPacket(msg);
      if (packet?.type === 'dmx') this.latest.set(packet.portAddress, packet.data.slice());
    });
  }
  static async open(): Promise<ArtNetProbe> {
    const socket = createSocket('udp4');
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    onDispose(() => new Promise<void>((resolve) => socket.close(() => resolve())));
    return new ArtNetProbe(socket);
  }
  get port(): number {
    return this.socket.address().port;
  }
}

function sacnConfig(port: number, universe = 1): OutputConfig['universes'][number] {
  return {
    universe,
    enabled: true,
    keepAlive: true,
    outputs: [
      {
        protocol: 'sacn',
        mode: 'unicast',
        unicastAddresses: ['127.0.0.1'],
        port,
        priority: 110,
        sourceName: 'M1 test',
        sync: false,
        previewData: false,
      },
    ],
  };
}

function artnetConfig(port: number, universe: number): OutputConfig['universes'][number] {
  return {
    universe,
    enabled: true,
    keepAlive: true,
    outputs: [
      {
        protocol: 'artnet',
        mode: 'unicast',
        unicastAddresses: ['127.0.0.1'],
        port,
        broadcast: false,
        sync: false,
      },
    ],
  };
}

async function setupAdmin(server: TestServer): Promise<string> {
  const res = await api(server, 'POST', v1('/setup'), { body: { name: 'Admin', pin: '1234' } });
  expect(res.status).toBe(201);
  const session = res.cookies.find((c) => c.name === 'beacon_session');
  return `beacon_session=${session?.value ?? ''}`;
}

async function setChannel(
  server: TestServer,
  cookie: string,
  universe: number,
  channel: number,
  value: number | null,
): Promise<void> {
  const res = await api(server, 'POST', v1('/commands/output.setChannelTest'), {
    cookie,
    body: { universe, channel, value },
  });
  expect(res.status).toBe(200);
}

describe('M1 exit: API -> real engine -> network', () => {
  it('sets a channel over the API and receives it as sACN, then releases it', async () => {
    const sacn = await SacnProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        universes: [sacnConfig(sacn.port)],
      });
    });
    const cookie = await setupAdmin(server);

    // The stream is up and idle.
    await waitUntil(() => sacn.latest.has(1), 'the first sACN packet');
    const first = sacn.latest.get(1) as SacnDataPacket;
    expect(first.sourceName).toBe('M1 test');
    expect(first.priority).toBe(110);
    expect(sacn.slot(1, 10)).toBe(0);

    await setChannel(server, cookie, 1, 10, 255);
    await waitUntil(() => sacn.slot(1, 10) === 255, 'slot 10 = 255');
    expect(sacn.slot(1, 9)).toBe(0);
    expect(sacn.slot(1, 11)).toBe(0);

    await setChannel(server, cookie, 1, 10, null);
    await waitUntil(() => sacn.slot(1, 10) === 0, 'slot 10 released');

    // The engine reports itself through the status endpoint.
    const status = await api<{ engine: Record<string, unknown> }>(server, 'GET', v1('/status'), {
      cookie,
    });
    expect(status.body.engine).toMatchObject({ engine: 'real', running: true, universeCount: 16 });
    expect(status.body.engine['frames'] as number).toBeGreaterThan(0);
    await waitUntil(
      () => (server.services.engine.stats()['packetsSent'] as number) > 0,
      'packet counters',
    );
  });

  it('sends Art-Net unicast the same way', async () => {
    const artnet = await ArtNetProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        // Beacon universe 3 -> Art-Net port-address 2 (universe - 1).
        universes: [artnetConfig(artnet.port, 3)],
      });
    });
    const cookie = await setupAdmin(server);

    await waitUntil(() => artnet.latest.has(2), 'the first ArtDmx packet');
    await setChannel(server, cookie, 3, 10, 255);
    await waitUntil(() => artnet.latest.get(2)?.[9] === 255, 'slot 10 = 255');
    await setChannel(server, cookie, 3, 10, null);
    await waitUntil(() => artnet.latest.get(2)?.[9] === 0, 'slot 10 released');
  });

  it('sends several universes and protocols at once', async () => {
    const sacn = await SacnProbe.open();
    const artnet = await ArtNetProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        universes: [
          sacnConfig(sacn.port, 1),
          {
            universe: 2,
            enabled: true,
            keepAlive: true,
            outputs: [...sacnConfig(sacn.port, 2).outputs, ...artnetConfig(artnet.port, 2).outputs],
          },
        ],
      });
    });
    const cookie = await setupAdmin(server);
    await setChannel(server, cookie, 2, 5, 77);
    await waitUntil(() => sacn.slot(2, 5) === 77, 'sACN universe 2');
    await waitUntil(() => artnet.latest.get(1)?.[4] === 77, 'Art-Net port-address 1');
    expect(sacn.slot(1, 5)).toBe(0);
  });

  it('applies PUT /outputs live: packets move to the new destination, state is kept', async () => {
    const oldProbe = await SacnProbe.open();
    const newProbe = await SacnProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        universes: [sacnConfig(oldProbe.port)],
      });
    });
    const cookie = await setupAdmin(server);
    await setChannel(server, cookie, 1, 10, 200);
    await waitUntil(() => oldProbe.slot(1, 10) === 200, 'slot 10 on the old port');

    const put = await api<OutputConfig>(server, 'PUT', v1('/outputs'), {
      cookie,
      body: { frameRateHz: 44, universes: [sacnConfig(newProbe.port)] },
    });
    expect(put.status).toBe(200);

    // The channel test layer survived the switch.
    await waitUntil(() => newProbe.slot(1, 10) === 200, 'slot 10 on the new port');
    // The old stream was ended properly (stream-terminated packets), and went quiet.
    await waitUntil(() => oldProbe.terminated, 'stream termination on the old port');
    const settled = oldProbe.count;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(oldProbe.count).toBe(settled);

    // Control still works on the new engine, and the setting was persisted.
    await setChannel(server, cookie, 1, 10, 33);
    await waitUntil(() => newProbe.slot(1, 10) === 33, 'a later change on the new port');
    const stored = await api<OutputConfig>(server, 'GET', v1('/outputs'), { cookie });
    expect(stored.body.universes[0]?.outputs[0]).toMatchObject({ port: newProbe.port });
  });

  it('keeps the old outputs running when the new configuration cannot be opened', async () => {
    const probe = await SacnProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        universes: [sacnConfig(probe.port)],
      });
    });
    const cookie = await setupAdmin(server);
    await waitUntil(() => probe.latest.has(1), 'the first packet');

    const bad = await api<{ error: { code: string; message: string } }>(
      server,
      'PUT',
      v1('/outputs'),
      {
        cookie,
        body: {
          frameRateHz: 44,
          // 203.0.113.0/24 (TEST-NET-3) is not a local address: binding to it fails.
          universes: [
            {
              universe: 1,
              outputs: [
                {
                  protocol: 'sacn',
                  mode: 'unicast',
                  unicastAddresses: ['127.0.0.1'],
                  interface: '203.0.113.7',
                },
              ],
            },
          ],
        },
      },
    );
    expect(bad.status).toBe(409);
    expect(bad.body.error.message).toMatch(/could not apply/i);

    // Nothing changed: still running with the old config, still persisted as before.
    await setChannel(server, cookie, 1, 1, 9);
    await waitUntil(() => probe.slot(1, 1) === 9, 'the old output still carries changes');
    const stored = await api<OutputConfig>(server, 'GET', v1('/outputs'), { cookie });
    expect(stored.body.universes[0]?.outputs[0]).toMatchObject({ port: probe.port });
  });

  it('exposes universe data to the server as independent copies', async () => {
    const sacn = await SacnProbe.open();
    const server = await makeServer({ engine: new RealEngine() }, (s) => {
      s.services.system.settings.set('outputs', {
        frameRateHz: 44,
        artnetDiscovery: true,
        universes: [sacnConfig(sacn.port)],
      });
    });
    const cookie = await setupAdmin(server);
    await setChannel(server, cookie, 1, 3, 42);
    await waitUntil(() => server.services.engine.getUniverse(1)[2] === 42, 'universe data');
    const frame = server.services.engine.getUniverse(1);
    expect(frame).toHaveLength(512);
    // getUniverse returns a copy, not a live view.
    frame[2] = 0;
    expect(server.services.engine.getUniverse(1)[2]).toBe(42);
  });
});
