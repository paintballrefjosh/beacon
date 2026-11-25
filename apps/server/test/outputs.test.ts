import { BeaconError, DEFAULT_OUTPUT_CONFIG, outputConfigSchema } from '@beacon/core';
import type { AuditEntry, OutputConfig, ShowChangeEvent } from '@beacon/core';
import type { ArtNetNode, DiscoverArtNetOptions, Ipv4Interface } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import {
  DEFAULT_SACN_SYNC_UNIVERSE,
  outputUniverseCount,
  planOutputs,
  resolveInterface,
} from '../src/engine/output-plan.js';
import type { NetworkServices } from '../src/services.js';
import { api, createUserAndLogin, disposeAll, makeServer, v1 } from './helpers.js';

afterEach(disposeAll);

const LAN: Ipv4Interface = {
  name: 'eth0',
  address: '192.168.1.10',
  netmask: '255.255.255.0',
  broadcast: '192.168.1.255',
  cidr: 24,
  mac: '00:11:22:33:44:55',
  internal: false,
};
const LOOPBACK: Ipv4Interface = {
  name: 'lo',
  address: '127.0.0.1',
  netmask: '255.0.0.0',
  broadcast: '127.255.255.255',
  cidr: 8,
  mac: '00:00:00:00:00:00',
  internal: true,
};
const NODE = {
  type: 'pollReply',
  ip: '192.168.1.50',
  port: 6454,
  versionInfo: 14,
  netSwitch: 0,
  subSwitch: 0,
  oem: 0x1234,
  estaManufacturer: 0x7ff0,
  shortName: 'Stage box',
  longName: 'Stage left DMX node',
  nodeReport: '#0001 [0000] ok',
  numPorts: 2,
  outputPortAddresses: [0, 1],
  inputPortAddresses: [],
  mac: 'aa:bb:cc:dd:ee:ff',
  bindIndex: 1,
  ports: [],
  status1: 0,
  status2: 0x08,
  style: 0,
  programmingAuthority: 'unknown',
  rdmCapable: false,
  supports15Bit: true,
  webConfig: false,
  dhcp: false,
  sourceAddress: '192.168.1.50',
} as const satisfies ArtNetNode;

function fakeNetwork(): NetworkServices & { discoveries: DiscoverArtNetOptions[] } {
  const discoveries: DiscoverArtNetOptions[] = [];
  return {
    discoveries,
    listInterfaces: () => [LOOPBACK, LAN],
    discoverArtNetNodes: (options) => {
      discoveries.push(options);
      return Promise.resolve([NODE]);
    },
  };
}

const sacnUnicast = (universe: number, address = '10.0.0.5'): OutputConfig['universes'][number] =>
  outputConfigSchema.parse({
    universes: [
      { universe, outputs: [{ protocol: 'sacn', mode: 'unicast', unicastAddresses: [address] }] },
    ],
  }).universes[0] as OutputConfig['universes'][number];

describe('output configuration API', () => {
  async function setup() {
    const engine = new FakeEngine();
    const network = fakeNetwork();
    const server = await makeServer({ engine, network });
    const admin = await createUserAndLogin(server, 'admin');
    return { server, engine, network, admin };
  }

  it('starts the engine with the stored configuration, defaulting to sACN multicast 1-16', async () => {
    const { server, engine, admin } = await setup();
    expect(engine.started).toBe(true);
    expect(engine.appliedConfigs).toEqual([DEFAULT_OUTPUT_CONFIG]);
    const res = await api<OutputConfig>(server, 'GET', v1('/outputs'), { cookie: admin.cookie });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(DEFAULT_OUTPUT_CONFIG);
    expect(res.body.universes).toHaveLength(16);
  });

  it('PUT validates, applies to the engine, persists, audits and emits show.changes', async () => {
    const { server, engine, admin } = await setup();
    const events: ShowChangeEvent[] = [];
    server.services.bus.subscribe((e) => {
      if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
    });
    const body = { frameRateHz: 30, universes: [sacnUnicast(1), sacnUnicast(20, '10.0.0.6')] };

    const put = await api<OutputConfig>(server, 'PUT', v1('/outputs'), {
      cookie: admin.cookie,
      body,
    });
    expect(put.status).toBe(200);
    expect(put.body.frameRateHz).toBe(30);
    expect(put.body.universes.map((u) => u.universe)).toEqual([1, 20]);
    // Schema defaults were filled in.
    expect(put.body.universes[0]?.outputs[0]).toMatchObject({ priority: 100, previewData: false });

    expect(engine.appliedConfigs.at(-1)).toEqual(put.body);
    const get = await api<OutputConfig>(server, 'GET', v1('/outputs'), { cookie: admin.cookie });
    expect(get.body).toEqual(put.body);
    expect(server.services.system.settings.outputs).toEqual(put.body);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ entity: 'settings', op: 'update', ids: ['outputs'] });

    const audit = await api<AuditEntry[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { command: 'outputs.update' },
    });
    expect(audit.body).toHaveLength(1);
    expect(audit.body[0]).toMatchObject({ ok: true, actor: { displayName: 'admin-user' } });
  });

  it('rejects invalid configurations with 400 and leaves everything untouched', async () => {
    const { server, engine, admin } = await setup();
    const before = engine.appliedConfigs.length;
    const put = (body: unknown) =>
      api<{ error: { code: string; message: string; issues?: { message: string }[] } }>(
        server,
        'PUT',
        v1('/outputs'),
        { cookie: admin.cookie, body },
      );

    // Schema-level errors.
    expect((await put({ universes: [{ universe: 0, outputs: [] }] })).status).toBe(400);
    expect((await put({ frameRateHz: 60 })).status).toBe(400);
    expect(
      (
        await put({
          universes: [{ universe: 1, outputs: [{ protocol: 'sacn', mode: 'unicast' }] }],
        })
      ).status,
    ).toBe(400);

    // Valid shape, but the output layer cannot run it.
    const enttec = await put({
      universes: [{ universe: 1, outputs: [{ protocol: 'enttec', port: 2 }] }],
    });
    expect(enttec.status).toBe(400);
    expect(enttec.body.error.issues?.[0]?.message).toMatch(/Enttec/);
    const v6 = await put({
      universes: [
        {
          universe: 1,
          outputs: [{ protocol: 'artnet', mode: 'unicast', unicastAddresses: ['fe80::1'] }],
        },
      ],
    });
    expect(v6.status).toBe(400);
    const nic = await put({
      universes: [{ universe: 1, outputs: [{ protocol: 'sacn', interface: 'wlan9' }] }],
    });
    expect(nic.status).toBe(400);
    expect(nic.body.error.issues?.[0]?.message).toMatch(/wlan9/);

    expect(engine.appliedConfigs).toHaveLength(before);
    expect(server.services.system.settings.outputs).toEqual(DEFAULT_OUTPUT_CONFIG);
  });

  it('accepts a named interface that exists', async () => {
    const { server, admin } = await setup();
    const put = await api(server, 'PUT', v1('/outputs'), {
      cookie: admin.cookie,
      body: { universes: [{ universe: 1, outputs: [{ protocol: 'sacn', interface: 'eth0' }] }] },
    });
    expect(put.status).toBe(200);
  });

  it('does not save a configuration the engine could not apply, and audits the failure', async () => {
    const { server, engine, admin } = await setup();
    engine.failNextApply = BeaconError.conflict('Could not apply the output configuration: x');
    const conflict = await api<{ error: { code: string; message: string } }>(
      server,
      'PUT',
      v1('/outputs'),
      { cookie: admin.cookie, body: { universes: [sacnUnicast(1)] } },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toMatch(/could not apply/i);

    // An unexpected engine error is a generic 500 that does not leak its message.
    engine.failNextApply = new Error('secret socket detail');
    const crash = await api(server, 'PUT', v1('/outputs'), {
      cookie: admin.cookie,
      body: { universes: [sacnUnicast(1)] },
    });
    expect(crash.status).toBe(500);
    expect(JSON.stringify(crash.body)).not.toContain('secret socket detail');

    expect(server.services.system.settings.outputs).toEqual(DEFAULT_OUTPUT_CONFIG);
    const audit = await api<AuditEntry[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { command: 'outputs.update' },
    });
    expect(audit.body).toHaveLength(2);
    expect(audit.body.every((entry) => !entry.ok)).toBe(true);
  });

  it('enforces permissions: show.view reads, output.configure writes and discovers', async () => {
    const { server, network } = await setup();
    const operator = await createUserAndLogin(server, 'operator');
    const programmer = await createUserAndLogin(server, 'programmer');

    for (const user of [operator, programmer]) {
      const get = await api(server, 'GET', v1('/outputs'), { cookie: user.cookie });
      expect(get.status).toBe(200);
    }
    for (const [method, url] of [
      ['PUT', '/outputs'],
      ['GET', '/outputs/interfaces'],
      ['GET', '/outputs/nodes'],
    ] as const) {
      for (const user of [operator, programmer]) {
        const res = await api(server, method, v1(url), {
          cookie: user.cookie,
          ...(method === 'PUT' ? { body: { universes: [] } } : {}),
        });
        expect(res.status, `${method} ${url} as ${user.name}`).toBe(403);
      }
      expect((await api(server, method, v1(url))).status).toBe(401);
    }
    expect(network.discoveries).toHaveLength(0);

    // An API token with only output.configure may write.
    const admin = await createUserAndLogin(server, 'admin', 'root');
    const created = await api<{ secret: string }>(server, 'POST', v1('/tokens'), {
      cookie: admin.cookie,
      body: { name: 'outputs', permissions: ['output.configure', 'show.view'] },
    });
    const put = await api(server, 'PUT', v1('/outputs'), {
      token: created.body.secret,
      body: { universes: [] },
    });
    expect(put.status).toBe(200);
  });

  it('lists interfaces', async () => {
    const { server, admin } = await setup();
    const res = await api<Ipv4Interface[]>(server, 'GET', v1('/outputs/interfaces'), {
      cookie: admin.cookie,
    });
    expect(res.status).toBe(200);
    expect(res.body.map((i) => i.name)).toEqual(['lo', 'eth0']);
    expect(res.body[1]).toMatchObject({ address: '192.168.1.10', broadcast: '192.168.1.255' });
  });

  it('lists the real interfaces of this machine by default', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const res = await api<Ipv4Interface[]>(server, 'GET', v1('/outputs/interfaces'), {
      cookie: admin.cookie,
    });
    expect(res.status).toBe(200);
    expect(res.body.some((i) => i.address === '127.0.0.1' && i.internal)).toBe(true);
  });

  it('discovers Art-Net nodes with a timeout and an optional interface', async () => {
    const { server, network, admin } = await setup();
    const res = await api<Record<string, unknown>[]>(server, 'GET', v1('/outputs/nodes'), {
      cookie: admin.cookie,
      query: { timeoutMs: '250', interface: 'eth0' },
    });
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ shortName: 'Stage box', ip: '192.168.1.50' });
    expect(res.body[0]).not.toHaveProperty('type');
    expect(network.discoveries).toEqual([{ timeoutMs: 250, interfaceAddress: '192.168.1.10' }]);

    await api(server, 'GET', v1('/outputs/nodes'), { cookie: admin.cookie });
    expect(network.discoveries[1]).toEqual({ timeoutMs: 1500 });

    expect(
      (
        await api(server, 'GET', v1('/outputs/nodes'), {
          cookie: admin.cookie,
          query: { timeoutMs: '5' },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await api(server, 'GET', v1('/outputs/nodes'), {
          cookie: admin.cookie,
          query: { interface: 'nope0' },
        })
      ).status,
    ).toBe(400);
  });

  it('turns a discovery failure into a 409', async () => {
    const network = fakeNetwork();
    network.discoverArtNetNodes = () => Promise.reject(new Error('bind EADDRINUSE'));
    const server = await makeServer({ network });
    const admin = await createUserAndLogin(server, 'admin');
    const res = await api<{ error: { code: string; message: string } }>(
      server,
      'GET',
      v1('/outputs/nodes'),
      { cookie: admin.cookie },
    );
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/discovery failed/i);
  });

  it('documents the output endpoints in the OpenAPI document', async () => {
    const { server } = await setup();
    const res = await api<{
      paths: Record<string, Record<string, { 'x-beacon-permission'?: string; tags?: string[] }>>;
    }>(server, 'GET', v1('/openapi.json'));
    const paths = res.body.paths;
    expect(paths['/outputs']?.['get']?.['x-beacon-permission']).toBe('show.view');
    expect(paths['/outputs']?.['put']?.['x-beacon-permission']).toBe('output.configure');
    expect(paths['/outputs/interfaces']?.['get']?.['x-beacon-permission']).toBe('output.configure');
    expect(paths['/outputs/nodes']?.['get']?.['x-beacon-permission']).toBe('output.configure');
    expect(paths['/outputs']?.['put']?.tags).toEqual(['Output']);
  });
});

describe('engine lifecycle', () => {
  it('starts the engine when the server is ready and stops it when the server closes', async () => {
    const engine = new FakeEngine();
    const server = await makeServer({ engine });
    expect(engine.started).toBe(true);
    expect(engine.stopped).toBe(false);
    await server.close();
    expect(engine.stopped).toBe(true);
  });

  it('starts with the persisted output configuration', async () => {
    const engine = new FakeEngine();
    const stored = outputConfigSchema.parse({ frameRateHz: 20, universes: [sacnUnicast(3)] });
    await makeServer({ engine }, (s) => s.services.system.settings.set('outputs', stored));
    expect(engine.appliedConfigs).toEqual([stored]);
  });

  it('keeps serving when the engine fails to start, and PUT /outputs can recover it', async () => {
    const engine = new FakeEngine();
    engine.failNextStart = new Error('no network');
    const server = await makeServer({ engine });
    expect(engine.started).toBe(false);
    const admin = await createUserAndLogin(server, 'admin');
    expect((await api(server, 'GET', v1('/status'), { cookie: admin.cookie })).status).toBe(200);
    const put = await api(server, 'PUT', v1('/outputs'), {
      cookie: admin.cookie,
      body: { universes: [] },
    });
    expect(put.status).toBe(200);
    expect(engine.appliedConfigs).toHaveLength(1);
  });

  it('publishes engine events on the bus (for the engine.events topic)', async () => {
    const engine = new FakeEngine();
    const server = await makeServer({ engine });
    const seen: unknown[] = [];
    server.services.bus.subscribe((e) => {
      if (e.topic === 'engine.events') seen.push(e.data);
    });
    engine.emitEvent({ type: 'restart', restarts: 2, reason: 'stalled', downMs: 40 });
    expect(seen).toEqual([{ type: 'restart', restarts: 2, reason: 'stalled', downMs: 40 }]);
    await server.close();
    // Detached on close: late events from a stopping engine are ignored.
    engine.emitEvent({ type: 'error', message: 'late', fatal: false });
    expect(seen).toHaveLength(1);
  });
});

describe('output plan', () => {
  const parse = (universes: unknown[]): OutputConfig => outputConfigSchema.parse({ universes });

  it('counts universes: at least 16, or the highest configured', () => {
    expect(outputUniverseCount(parse([]))).toBe(16);
    expect(outputUniverseCount(parse([{ universe: 3, outputs: [] }]))).toBe(16);
    expect(outputUniverseCount(parse([{ universe: 40, outputs: [] }]))).toBe(40);
    expect(outputUniverseCount(DEFAULT_OUTPUT_CONFIG)).toBe(16);
  });

  it('groups outputs that can share a transport, and splits the rest', () => {
    const plan = planOutputs(
      parse([
        { universe: 1, outputs: [{ protocol: 'sacn' }] },
        { universe: 2, outputs: [{ protocol: 'sacn' }] },
        { universe: 3, outputs: [{ protocol: 'sacn', priority: 50 }] },
        { universe: 4, outputs: [{ protocol: 'sacn', sourceName: 'FX' }] },
        {
          universe: 5,
          outputs: [
            { protocol: 'sacn', mode: 'unicast', unicastAddresses: ['10.0.0.2'] },
            { protocol: 'artnet' },
          ],
        },
        { universe: 6, enabled: false, outputs: [{ protocol: 'sacn' }] },
      ]),
    );
    expect(plan.problems).toEqual([]);
    expect(plan.transports.map((t) => [t.protocol, t.routes.map((r) => r.universe)])).toEqual([
      ['sacn', [1, 2]],
      ['sacn', [3]],
      ['sacn', [4]],
      ['sacn', [5]],
      ['artnet', [5]],
    ]);
    expect(plan.transports[0]).toMatchObject({ sourceName: 'Beacon', priority: 100 });
    expect(plan.transports[1]).toMatchObject({ priority: 50 });
    expect(
      plan.transports[3]?.protocol === 'sacn' && plan.transports[3].unicastDestinations,
    ).toEqual({ 5: ['10.0.0.2'] });
  });

  it('maps wire universes: sacnUniverse, Art-Net port-address + 1', () => {
    const plan = planOutputs(
      parse([
        { universe: 1, outputs: [{ protocol: 'sacn', sacnUniverse: 101 }] },
        { universe: 2, outputs: [{ protocol: 'artnet' }] },
        { universe: 3, outputs: [{ protocol: 'artnet', portAddress: 0x0102 }] },
      ]),
    );
    expect(plan.transports[0]?.routes).toEqual([{ universe: 1, wireUniverse: 101 }]);
    expect(plan.transports[1]?.routes).toEqual([
      { universe: 2, wireUniverse: 2 },
      { universe: 3, wireUniverse: 0x0103 },
    ]);
  });

  it('opens a second transport when two Beacon universes share a wire universe', () => {
    const plan = planOutputs(
      parse([
        { universe: 1, outputs: [{ protocol: 'sacn', sacnUniverse: 7 }] },
        { universe: 2, outputs: [{ protocol: 'sacn', sacnUniverse: 7 }] },
      ]),
    );
    expect(plan.problems).toEqual([]);
    expect(plan.transports.map((t) => t.routes)).toEqual([
      [{ universe: 1, wireUniverse: 7 }],
      [{ universe: 2, wireUniverse: 7 }],
    ]);
  });

  it('merges destinations of repeated outputs for one universe', () => {
    const plan = planOutputs(
      parse([
        {
          universe: 1,
          outputs: [
            { protocol: 'sacn', mode: 'unicast', unicastAddresses: ['10.0.0.2'] },
            { protocol: 'sacn', mode: 'unicast', unicastAddresses: ['10.0.0.3', '10.0.0.2'] },
            { protocol: 'sacn' },
            { protocol: 'sacn' },
          ],
        },
      ]),
    );
    expect(plan.transports).toHaveLength(2);
    const unicast = plan.transports.find((t) => t.mode === 'unicast');
    expect(unicast?.unicastDestinations).toEqual({ 1: ['10.0.0.2', '10.0.0.3'] });
    const multicast = plan.transports.find((t) => t.mode === 'multicast');
    expect(multicast?.routes).toEqual([{ universe: 1, wireUniverse: 1 }]);
  });

  it('uses a default sync universe and rejects clashes', () => {
    const ok = planOutputs(parse([{ universe: 1, outputs: [{ protocol: 'sacn', sync: true }] }]));
    expect(ok.transports[0]).toMatchObject({ syncUniverse: DEFAULT_SACN_SYNC_UNIVERSE });
    const clash = planOutputs(
      parse([{ universe: 5, outputs: [{ protocol: 'sacn', sync: true, syncUniverse: 5 }] }]),
    );
    expect(clash.problems.join()).toMatch(/sync universe/);
  });

  it('applies the unicast port only to unicast outputs', () => {
    const plan = planOutputs(
      parse([
        { universe: 1, outputs: [{ protocol: 'sacn', port: 9999 }] },
        {
          universe: 2,
          outputs: [
            { protocol: 'sacn', mode: 'unicast', unicastAddresses: ['10.0.0.1'], port: 9999 },
          ],
        },
      ]),
    );
    expect(plan.transports.map((t) => t.port)).toEqual([undefined, 9999]);
  });

  it('resolves interfaces by address or name', () => {
    const nics = [LOOPBACK, LAN];
    expect(resolveInterface(undefined, nics)).toEqual({ address: undefined });
    expect(resolveInterface('eth0', nics)).toEqual({ address: '192.168.1.10' });
    expect(resolveInterface('192.168.1.10', nics)).toEqual({ address: '192.168.1.10' });
    // A literal address that is not up right now is passed through (the OS reports the bind error).
    expect(resolveInterface('10.9.9.9', nics)).toEqual({ address: '10.9.9.9' });
    expect(resolveInterface('wlan0', nics).problem).toMatch(/wlan0/);
  });
});
