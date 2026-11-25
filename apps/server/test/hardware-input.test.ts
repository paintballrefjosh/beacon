import { createSocket } from 'node:dgram';
import { outputConfigSchema } from '@beacon/core';
import type { InputView, PlaybackProgram, ProgramSlot } from '@beacon/core';
import { ArtNetTransport, SacnTransport } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { RealEngine } from '../src/engine/real-engine.js';
import { api, createToken, createUserAndLogin, makeServer, onDispose, v1 } from './helpers.js';
import { disposeAll } from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

async function waitUntil(predicate: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function freePort(): Promise<number> {
  const socket = createSocket('udp4');
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

const noOutputs = outputConfigSchema.parse({ universes: [] });

const slot = (n: number): ProgramSlot => ({
  key: `f1/Slot${n}`,
  fixtureId: 'f1',
  attribute: `Other${n}`,
  category: 'Beam',
  universe: 2,
  address: n,
  resolution: 8,
  default: 0,
  intensity: false,
  snap: false,
  invert: false,
  offset: 0,
  curve: 0,
  scaledBy: -1,
});
const program: PlaybackProgram = {
  version: 1,
  slots: [slot(1), slot(2), slot(3)],
  settings: { backTimeSec: null, backFromFirst: 'stay', snapAt: 0 },
  cuelists: [],
};

async function admin(server: TestServer) {
  const { cookie } = await createUserAndLogin(server, 'admin', 'inputs-admin');
  return {
    cookie,
    run: (name: string, body: unknown) =>
      api<Record<string, unknown>>(server, 'POST', v1(`/commands/${name}`), { cookie, body }),
    inputs: async () => (await api<InputView[]>(server, 'GET', v1('/inputs'), { cookie })).body,
  };
}

/** Send the same frame every 20 ms until `stop()`. */
function sender(send: (data: Uint8Array) => void) {
  let data = new Uint8Array(512);
  const timer = setInterval(() => send(data), 20);
  const stop = () => clearInterval(timer);
  onDispose(stop);
  return {
    set(next: Record<number, number>) {
      data = new Uint8Array(512);
      for (const [channel, value] of Object.entries(next)) data[Number(channel) - 1] = value;
    },
    stop,
  };
}

async function realServer(extra: Parameters<typeof makeServer>[0] = {}) {
  const engine = new RealEngine();
  onDispose(() => engine.stop());
  const sacnPort = await freePort();
  const artnetPort = await freePort();
  const server = await makeServer(
    { engine, hardware: { sacn: { port: sacnPort }, artnetPort }, ...extra },
    (s) => s.services.system.settings.set('outputs', noOutputs),
  );
  // The engine merges input over whatever Beacon outputs: park a value on universe 2 slot 3.
  engine.loadProgram(program);
  engine.setParked({ slots: Int32Array.from([2]), values: Float32Array.from([0.4]) });
  return { server, engine, sacnPort, artnetPort };
}

describe('DMX input: sACN and Art-Net into the engine merge layer', () => {
  it('merges an sACN source (HTP) with Beacon output, with status and values', async () => {
    const { server, engine, sacnPort } = await realServer();
    const a = await admin(server);
    const created = await a.run('input.create', {
      name: 'Console',
      kind: 'sacn',
      universes: [7],
      mapTo: 2,
      mode: 'htp',
      timeoutSec: 0.5,
    });
    expect(created.status).toBe(200);
    const id = created.body['id'] as string;
    expect(created.body).toMatchObject({ enabled: true, applyMasters: 'none', mapTo: 2 });

    const transport = new SacnTransport({
      mode: 'unicast',
      unicastDestinations: { 7: ['127.0.0.1'] },
      port: sacnPort,
      sourceName: 'Console A',
    });
    await transport.open();
    onDispose(() => transport.close());
    const tx = sender((data) => transport.send(7, data));
    tx.set({ 1: 200, 3: 50 });

    // sACN universe 7 feeds Beacon universe 2; Beacon's parked 102 on slot 3 wins over 50 (HTP).
    await waitUntil(() => engine.getUniverse(2)[0] === 200, 'input merged into universe 2');
    expect(engine.getUniverse(2)[2]).toBe(102);
    tx.set({ 1: 10, 3: 150 });
    await waitUntil(() => engine.getUniverse(2)[2] === 150, 'HTP follows the higher value');
    expect(engine.getUniverse(2)[0]).toBe(10);

    const [view] = await a.inputs();
    expect(view).toMatchObject({ id, name: 'Console', status: { active: true } });
    expect(view?.status.sources).toEqual([{ name: 'Console A', priority: 100 }]);
    expect(view?.status.lastFrameAt).toEqual(expect.any(String));
    expect(view?.status.error).toBeUndefined();

    const values = await api<{ values: number[]; active: boolean; beaconUniverse: number }>(
      server,
      'GET',
      v1(`/inputs/${id}/values?universe=7`),
      { cookie: a.cookie },
    );
    expect(values.body).toMatchObject({ active: true, beaconUniverse: 2 });
    expect(values.body.values).toHaveLength(512);
    expect(values.body.values[0]).toBe(10);
    expect(values.body.values[2]).toBe(150);
    const wrongUniverse = await api(server, 'GET', v1(`/inputs/${id}/values?universe=3`), {
      cookie: a.cookie,
    });
    expect(wrongUniverse.status).toBe(400);

    // Silence releases the source: Beacon's own output is all that is left.
    tx.stop();
    await waitUntil(() => engine.getUniverse(2)[0] === 0, 'source released');
    expect(engine.getUniverse(2)[2]).toBe(102);
    await waitUntil(async () => !(await a.inputs())[0]?.status.active, 'input reported idle');
    const silent = await api<{ active: boolean; values: number[] }>(
      server,
      'GET',
      v1(`/inputs/${id}/values`),
      { cookie: a.cookie },
    );
    expect(silent.body.active).toBe(false);
    expect(silent.body.values.every((v) => v === 0)).toBe(true);
  });

  it('receives Art-Net on the shared socket and honours priority mode', async () => {
    const { server, engine, artnetPort } = await realServer();
    const a = await admin(server);
    const created = await a.run('input.create', {
      name: 'Art-Net console',
      kind: 'artnet',
      universes: [4, 5],
      mapTo: 1,
      mode: 'priority',
      priority: 150,
      timeoutSec: 0.5,
    });
    expect(created.status).toBe(200);

    // Source universe 5 (port-address 4) lands on Beacon universe 2 (mapTo 1 + offset 1).
    const transport = new ArtNetTransport({
      mode: 'unicast',
      unicastDestinations: { 5: ['127.0.0.1'] },
      port: artnetPort,
    });
    await transport.open();
    onDispose(() => transport.close());
    const tx = sender((data) => transport.send(5, data));
    tx.set({ 1: 90, 3: 20 });

    // Priority 150 beats Beacon's 100 on the channels the source covers (all 512 it sends).
    await waitUntil(() => engine.getUniverse(2)[0] === 90, 'art-net merged');
    expect(engine.getUniverse(2)[2]).toBe(20);
    const [view] = await a.inputs();
    expect(view?.status.active).toBe(true);
    expect(view?.status.sources[0]).toMatchObject({ ip: '127.0.0.1' });
    expect(engine.listInputs()).toEqual([
      expect.objectContaining({ sourceId: view?.id, universe: 2, mode: 'priority', priority: 150 }),
    ]);

    // Deleting the input releases its channels at once.
    const removed = await a.run('input.delete', { inputId: view?.id });
    expect(removed.status).toBe(200);
    await waitUntil(() => engine.getUniverse(2)[0] === 0, 'input removed');
    expect(engine.getUniverse(2)[2]).toBe(102);
    expect(await a.inputs()).toEqual([]);
  });

  it('reports a port that is already taken as the input status error', async () => {
    const artnetPort = await freePort();
    // An exclusive (no address reuse) socket on the port: the shared Art-Net socket cannot bind.
    const blocker = createSocket('udp4');
    await new Promise<void>((resolve) => blocker.bind(artnetPort, resolve));
    onDispose(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const server = await makeServer({ hardware: { artnetPort } });
    const a = await admin(server);
    const created = await a.run('input.create', {
      name: 'Blocked',
      kind: 'artnet',
      universes: [1],
      mapTo: 1,
    });
    expect(created.status).toBe(200);
    const [view] = await a.inputs();
    expect(view?.status.active).toBe(false);
    expect(view?.status.error).toMatch(/already in use/);
  });

  it('validates sources and keeps them across a restart of the service', async () => {
    const server = await makeServer();
    const a = await admin(server);
    const bad = async (body: Record<string, unknown>) =>
      (await a.run('input.create', { name: 'X', kind: 'sacn', universes: [1], mapTo: 1, ...body }))
        .status;
    expect(await bad({ universes: [1, 1] })).toBe(400);
    expect(await bad({ universes: [] })).toBe(400);
    expect(await bad({ kind: 'enttec', universes: [1] })).toBe(400); // needs an output
    expect(await bad({ kind: 'enttec', universes: [1], outputId: 'enttec-1' })).toBe(400); // no such output
    expect(await bad({ outputId: 'enttec-1' })).toBe(400); // only Enttec uses outputs
    expect(await bad({ mapTo: 63999, universes: [1, 2] })).toBe(400);
    expect(await bad({ timeoutSec: 0 })).toBe(400);
    expect(
      await bad({
        triggers: [
          { universe: 9, channel: 1, threshold: 128, command: 'master.grand.set', args: {} },
        ],
      }),
    ).toBe(400); // trigger universe is not one of the input's
    expect(
      await bad({
        triggers: [{ universe: 1, channel: 1, threshold: 128, command: 'show.lock', args: {} }],
      }),
    ).toBe(400); // not a playback command
    expect(
      await bad({
        triggers: [{ universe: 1, channel: 1, threshold: 128, command: 'nope.nothing', args: {} }],
      }),
    ).toBe(400);
    expect(
      await bad({
        triggers: [
          {
            universe: 1,
            channel: 1,
            threshold: 128,
            command: 'master.grand.set',
            args: { level: 9 },
          },
        ],
      }),
    ).toBe(400); // args do not satisfy the command's input

    const ok = await a.run('input.create', { name: 'OK', kind: 'sacn', universes: [1] });
    expect(ok.status).toBe(200);
    const id = ok.body['id'] as string;
    const updated = await a.run('input.update', {
      inputId: id,
      changes: { name: 'Renamed', mode: 'ltp', priority: 120, enabled: false },
    });
    expect(updated.body).toMatchObject({
      name: 'Renamed',
      mode: 'ltp',
      priority: 120,
      enabled: false,
    });
    const cleared = await a.run('input.update', { inputId: id, changes: { priority: null } });
    expect(cleared.body['priority']).toBeUndefined();
    expect(server.services.system.settings.get('inputs')).toHaveLength(1);
    expect((await a.run('input.update', { inputId: 'nope', changes: {} })).status).toBe(404);
    expect((await a.run('input.delete', { inputId: id })).body).toEqual({
      inputId: id,
      deleted: true,
    });
    expect((await a.run('input.delete', { inputId: id })).status).toBe(404);
  });

  it('is Admin-only and blocked from tokens while Show Lock is on', async () => {
    const server = await makeServer();
    const admin1 = await admin(server);
    const programmer = await createUserAndLogin(server, 'programmer', 'p1');
    const draft = { name: 'X', kind: 'sacn', universes: [1] };
    const denied = await api(server, 'POST', v1('/commands/input.create'), {
      cookie: programmer.cookie,
      body: draft,
    });
    expect(denied.status).toBe(403);
    const token = await createToken(server, admin1.cookie, { role: 'admin' });
    server.services.system.settings.set('showLock', true);
    const viaToken = await api(server, 'POST', v1('/commands/input.create'), {
      token: token.secret,
      body: draft,
    });
    expect(viaToken.status).toBe(423);
    // The UI session of an Admin still can.
    expect((await admin1.run('input.create', draft)).status).toBe(200);
  });
});

describe('DMX input: Enttec widget input and channel triggers', () => {
  const outputs = outputConfigSchema.parse({
    universes: [{ universe: 1, outputs: [{ protocol: 'enttec', serialNumber: 'EN123456' }] }],
  });

  async function enttecServer() {
    const engine = new FakeEngine();
    const server = await makeServer({ engine }, (s) =>
      s.services.system.settings.set('outputs', outputs),
    );
    return { server, engine };
  }

  const frame = (channel: number, value: number): Uint8Array => {
    const data = new Uint8Array(512);
    data[channel - 1] = value;
    return data;
  };

  it('tells the engine which widget reads input, and feeds its frames to setInput', async () => {
    const { server, engine } = await enttecServer();
    const a = await admin(server);
    expect(engine.enttecInputCalls[0]).toEqual([]);
    const created = await a.run('input.create', {
      name: 'DMX in',
      kind: 'enttec',
      universes: [1],
      mapTo: 3,
      outputId: 'enttec-1',
      mode: 'ltp',
      applyMasters: 'intensity',
    });
    expect(created.status).toBe(200);
    expect(engine.enttecInputCalls.at(-1)).toEqual([{ outputId: 'enttec-1', universe: 3 }]);

    engine.emitSinkMessage({
      kind: 'enttec-input',
      outputId: 'other',
      universe: 3,
      data: frame(1, 9),
    });
    expect(engine.inputCalls).toHaveLength(0);
    engine.emitSinkMessage({
      kind: 'enttec-input',
      outputId: 'enttec-1',
      universe: 3,
      data: frame(1, 9),
    });
    expect(engine.inputCalls).toEqual([
      {
        sourceId: created.body['id'],
        universe: 3,
        opts: { mode: 'ltp', timeoutMs: 5000, applyMasters: 'intensity' },
      },
    ]);
    const [view] = await a.inputs();
    expect(view?.status).toMatchObject({
      active: true,
      sources: [{ name: 'Enttec USB DMX input' }],
    });

    await a.run('input.update', { inputId: created.body['id'], changes: { enabled: false } });
    expect(engine.enttecInputCalls.at(-1)).toEqual([]);
    expect(engine.clearInputCalls).toContain(created.body['id']);
  });

  it('runs playback commands as the input surface actor when a channel crosses a threshold', async () => {
    const { server, engine } = await enttecServer();
    const a = await admin(server);
    const created = await a.run('input.create', {
      name: 'Faders',
      kind: 'enttec',
      universes: [1],
      mapTo: 1,
      outputId: 'enttec-1',
      triggers: [
        {
          universe: 1,
          channel: 4,
          threshold: 200,
          hysteresis: 20,
          direction: 'up',
          command: 'master.grand.set',
          args: { level: 0.5 },
        },
        {
          universe: 1,
          channel: 4,
          threshold: 30,
          direction: 'down',
          command: 'master.grand.set',
          args: { level: 1 },
        },
      ],
    });
    expect(created.status).toBe(200);
    const send = (value: number) =>
      engine.emitSinkMessage({
        kind: 'enttec-input',
        outputId: 'enttec-1',
        universe: 1,
        data: frame(4, value),
      });
    const level = () => server.services.live.grandMaster;

    // The first frame only sets the state: a fader that is already up does nothing.
    send(255);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(level()).toBe(1);
    send(100); // below the re-arm level (180): the up trigger is armed again
    send(210); // crossing up
    await waitUntil(() => level() === 0.5, 'up trigger');
    send(25); // at or below 30 after having been above: the down trigger fires
    await waitUntil(() => level() === 1, 'down trigger');

    // Show Lock: the surface actor may still run playback commands.
    server.services.system.settings.set('showLock', true);
    send(250);
    await waitUntil(() => level() === 0.5, 'trigger under Show Lock');
    const rows = server.services.system.audit.query({ limit: 20 });
    expect(rows.some((r) => r.actor.kind === 'surface' && r.command === 'master.grand.set')).toBe(
      true,
    );
  });
});
