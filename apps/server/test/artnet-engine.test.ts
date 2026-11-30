import { createSocket } from 'node:dgram';
import { outputConfigSchema } from '@beacon/core';
import { decodeArtNetPacket } from '@beacon/protocols';
import type { ArtDmxPacket } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { planOutputs } from '../src/engine/output-plan.js';
import type { ArtnetRouteTable } from '../src/engine/output-plan.js';
import { RealEngine } from '../src/engine/real-engine.js';
import { disposeAll, onDispose } from './helpers.js';

// Runtime Art-Net routing through the engine worker, over loopback only (unicast outputs).

afterEach(disposeAll);

async function receiver() {
  const socket = createSocket('udp4');
  const packets: ArtDmxPacket[] = [];
  socket.on('message', (message) => {
    const packet = decodeArtNetPacket(message);
    if (packet?.type === 'dmx') packets.push(packet);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  onDispose(() => {
    socket.close();
    return Promise.resolve();
  });
  return { port: socket.address().port, packets };
}

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('RealEngine Art-Net routing', () => {
  it('changes destinations while output runs, without restarting it', async () => {
    const configured = await receiver();
    const found = await receiver();
    const config = outputConfigSchema.parse({
      universes: [
        {
          universe: 1,
          outputs: [
            {
              protocol: 'artnet',
              mode: 'unicast',
              unicastAddresses: ['127.0.0.1'],
              port: configured.port,
            },
          ],
        },
      ],
    });
    const plan = planOutputs(config).transports[0];
    if (plan?.protocol !== 'artnet') throw new Error('no Art-Net plan');
    let table: ArtnetRouteTable = {};
    const engine = new RealEngine();
    onDispose(() => engine.stop());
    engine.setArtnetRouter(() => table);
    await engine.start(config);
    engine.setChannel(1, 1, 123);
    await waitUntil(
      () => configured.packets.some((p) => p.data[0] === 123),
      'the configured output',
    );
    expect(found.packets).toEqual([]);

    // The universe is also sent as Port-Address 40 somewhere else.
    table = {
      [plan.id]: {
        destinations: {},
        remaps: [{ universe: 1, portAddress: 40, addresses: ['127.0.0.1'], port: found.port }],
      },
    };
    engine.refreshArtnetRoutes();
    await waitUntil(() => found.packets.length > 3, 'the extra destination');
    expect(found.packets.at(-1)).toMatchObject({ portAddress: 40 });
    expect(found.packets.at(-1)?.data[0]).toBe(123);

    // The configured destination is replaced, then restored.
    table = { [plan.id]: { destinations: { 1: { addresses: [] } }, remaps: [] } };
    engine.refreshArtnetRoutes();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const silent = [configured.packets.length, found.packets.length];
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([configured.packets.length, found.packets.length]).toEqual(silent);

    table = {};
    engine.refreshArtnetRoutes();
    const before = configured.packets.length;
    await waitUntil(() => configured.packets.length > before + 3, 'the configured output again');
    // One sink all along: the sequence numbers carried on.
    expect(configured.packets.at(before)?.sequence).not.toBe(1);
    expect(engine.stats()).toMatchObject({ running: true, restarts: 0 });
  });
});
