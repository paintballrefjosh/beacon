import { outputConfigSchema } from '@beacon/core';
import type { EnttecOutputStatus, SerialDevices } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { RealEngine } from '../src/engine/real-engine.js';
import { classifySerialDevice, listSerialDevices } from '../src/hardware/serial.js';
import { api, createUserAndLogin, disposeAll, makeServer, onDispose, v1 } from './helpers.js';

afterEach(disposeAll);

const enttecConfig = {
  universes: [
    {
      universe: 1,
      outputs: [
        { protocol: 'enttec', serialNumber: 'EN123456', breakUs: 120, mabUs: 16, rateHz: 30 },
      ],
    },
  ],
};

describe('USB DMX output API', () => {
  it('accepts an Enttec output, applies it to the engine and reports its status', async () => {
    const engine = new FakeEngine();
    const server = await makeServer({ engine });
    const admin = await createUserAndLogin(server, 'admin', 'out-admin');
    const put = await api<{ universes: { outputs: { protocol: string }[] }[] }>(
      server,
      'PUT',
      v1('/outputs'),
      { cookie: admin.cookie, body: enttecConfig },
    );
    expect(put.status).toBe(200);
    expect(put.body.universes[0]?.outputs[0]).toMatchObject({
      protocol: 'enttec',
      serialNumber: 'EN123456',
      breakUs: 120,
      rateHz: 30,
      port: 1,
    });

    const status = await api<{ enttec: EnttecOutputStatus[] }>(
      server,
      'GET',
      v1('/outputs/status'),
      { cookie: admin.cookie },
    );
    expect(status.body.enttec).toEqual([
      expect.objectContaining({ id: 'enttec-1', universe: 1, connected: true }),
    ]);
    engine.enttecOverrides.set('enttec-1', { connected: false, error: 'Widget unplugged' });
    const down = await api<{ enttec: EnttecOutputStatus[] }>(server, 'GET', v1('/outputs/status'), {
      cookie: admin.cookie,
    });
    expect(down.body.enttec[0]).toMatchObject({ connected: false, error: 'Widget unplugged' });

    // Two unselected widgets cannot be told apart.
    const ambiguous = await api(server, 'PUT', v1('/outputs'), {
      cookie: admin.cookie,
      body: {
        universes: [
          { universe: 1, outputs: [{ protocol: 'enttec' }] },
          { universe: 2, outputs: [{ protocol: 'enttec' }] },
        ],
      },
    });
    expect(ambiguous.status).toBe(400);
  });

  it('lists serial devices through the injected lister, admin only', async () => {
    const devices: SerialDevices = {
      available: true,
      devices: [{ path: '/dev/ttyUSB0', serialNumber: 'EN123456', kind: 'enttec-pro' }],
    };
    const server = await makeServer({ hardware: { serial: () => Promise.resolve(devices) } });
    const admin = await createUserAndLogin(server, 'admin', 'serial-admin');
    const operator = await createUserAndLogin(server, 'operator', 'serial-op');
    const res = await api(server, 'GET', v1('/hardware/serial'), { cookie: admin.cookie });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(devices);
    const denied = await api(server, 'GET', v1('/hardware/serial'), { cookie: operator.cookie });
    expect(denied.status).toBe(403);
  });

  it('classifies widgets and reports an unavailable serial library as data, not an error', async () => {
    const classify = (info: object) => classifySerialDevice({ path: 'a', ...info } as never);
    expect(classify({ manufacturer: 'ENTTEC', match: 'known' })).toBe('enttec-pro');
    expect(classify({ manufacturer: 'DMXking.com', match: 'known' })).toBe('dmxking');
    expect(classify({ friendlyName: 'DMX USB PRO Mk2', match: 'known' })).toBe('enttec-pro-mk2');
    expect(classify({ match: 'ftdi' })).toBe('unknown');
    const broken = await listSerialDevices(() => Promise.reject(new Error('no bindings')));
    expect(broken).toMatchObject({ available: false, devices: [] });
    expect(broken.error).toMatch(/no bindings/);
  });

  it('RealEngine runs an Enttec output without a device: status is an error, stats count it', async () => {
    const engine = new RealEngine();
    onDispose(() => engine.stop());
    await engine.start(
      outputConfigSchema.parse({
        universes: [
          { universe: 1, outputs: [{ protocol: 'enttec', path: '/dev/does-not-exist' }] },
        ],
      }),
    );
    const deadline = Date.now() + 8000;
    while (!engine.enttecStatus()[0]?.error && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(engine.enttecStatus()).toEqual([
      expect.objectContaining({
        id: 'enttec-1',
        universe: 1,
        connected: false,
        error: expect.any(String) as unknown,
      }),
    ]);
    expect(engine.stats()).toMatchObject({ enttecOutputs: 1, enttecConnected: 0 });
    expect(engine.stats()['enttecError']).toEqual(expect.any(String));
  });
});
