import { afterEach, describe, expect, it } from 'vitest';
import { EngineHost } from '../src/index.js';
import { createMemoryHost, waitFor } from './helpers.js';

const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
});

function track<T extends { host: EngineHost }>(h: T): T {
  hosts.push(h.host);
  return h;
}

describe('EngineHost (worker integration)', () => {
  it('starts, applies a test channel to the shared buffer and the sink, and stops cleanly', async () => {
    const { host, messages, lastSeen } = track(createMemoryHost({ universeCount: 4 }));
    await host.start();
    expect(host.isRunning).toBe(true);

    host.setChannel(2, 10, 200);
    await waitFor(() => host.getUniverse(2)[9] === 200, 5000, 'buffer value');
    await waitFor(() => lastSeen.get(2)?.[9] === 200, 5000, 'sink value');
    expect(host.getUniverse(1)[9]).toBe(0);
    expect(lastSeen.get(1)?.[9]).toBe(0);

    // Release returns the channel to its default.
    host.setChannel(2, 10, null);
    await waitFor(() => host.getUniverse(2)[9] === 0, 5000, 'release');

    await host.stop();
    expect(host.isRunning).toBe(false);
    const closed = messages.find((m) => m.kind === 'memory-closed');
    expect(closed).toBeDefined();
    expect(closed && closed.kind === 'memory-closed' && closed.sends).toBeGreaterThan(0);
  });

  it('delivers every universe to the sink each frame, not only dirty ones', async () => {
    const { host, messages } = track(createMemoryHost({ universeCount: 4 }));
    await host.start();
    await host.waitForFrames(5);
    await host.stop();
    const closed = messages.find((m) => m.kind === 'memory-closed');
    if (closed?.kind !== 'memory-closed') throw new Error('no close message');
    expect(closed.sends).toBe(closed.frames * 4);
  });

  it('can run without any sink and can be restarted after stop', async () => {
    const host = new EngineHost({ universeCount: 2, frameRateHz: 44 });
    hosts.push(host);
    await host.start();
    await host.waitForFrames(3);
    await host.stop();
    await host.start();
    host.setChannel(1, 1, 99);
    await waitFor(() => host.getUniverse(1)[0] === 99, 5000, 'value after restart');
    await host.stop();
  });

  it('rejects start() when the sink module cannot be loaded', async () => {
    const host = new EngineHost({
      universeCount: 1,
      sinkModule: new URL('./does-not-exist.ts', import.meta.url),
    });
    hosts.push(host);
    await expect(host.start()).rejects.toThrow(/failed to start/);
    expect(host.isRunning).toBe(false);
    await host.stop();
  });

  it('validates arguments', async () => {
    const { host } = track(createMemoryHost({ universeCount: 2 }));
    expect(() => host.setChannel(0, 1, 1)).toThrow(RangeError);
    expect(() => host.setChannel(3, 1, 1)).toThrow(RangeError);
    expect(() => host.setChannel(1, 513, 1)).toThrow(RangeError);
    expect(() => host.setChannel(1, 1, 256)).toThrow(RangeError);
    expect(() => host.setGrandMaster(1.5)).toThrow(RangeError);
    expect(() => host.setIntensityMask(1, new Uint8Array(10))).toThrow(RangeError);
    expect(() => host.getUniverse(9)).toThrow(RangeError);
    expect(() => new EngineHost({ frameRateHz: 60 })).toThrow(RangeError);
    expect(() => new EngineHost({ frameRateHz: 0 })).toThrow(RangeError);
    expect(() => new EngineHost({ universeCount: 0 })).toThrow(RangeError);
    await host.stop();
  });

  it('applies grand master and blackout only to channels in the intensity mask', async () => {
    const { host } = track(createMemoryHost({ universeCount: 1 }));
    await host.start();
    const mask = new Uint8Array(512);
    mask[0] = 1; // channel 1 is an intensity channel, channel 2 is raw
    host.setIntensityMask(1, mask);
    host.setChannel(1, 1, 200);
    host.setChannel(1, 2, 200);
    host.setGrandMaster(0.5);
    await waitFor(() => host.getUniverse(1)[0] === 100, 5000, 'half intensity');
    expect(host.getUniverse(1)[1]).toBe(200);
    host.setBlackout(true);
    await waitFor(() => host.getUniverse(1)[0] === 0, 5000, 'blackout');
    expect(host.getUniverse(1)[1]).toBe(200);
    host.setBlackout(false);
    host.setGrandMaster(1);
    await waitFor(() => host.getUniverse(1)[0] === 200, 5000, 'restored');
    await host.stop();
  });
});
