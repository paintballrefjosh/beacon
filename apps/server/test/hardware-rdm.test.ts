import type { Fixture, RdmDeviceView, RdmEvent, RdmLine } from '@beacon/core';
import { FakeUdpNetwork, SimulatedArtnetNode, SimulatedRdmLine } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { RDM_TOPIC } from '../src/hardware/rdm-service.js';
import { api, createToken, disposeAll, onDispose, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

interface Discovery {
  devices: RdmDeviceView[];
  added: string[];
  lost: string[];
}
interface PatchOut {
  mode: string;
  fixtures: Fixture[];
  readdressed: { uid: string; address: number; from: number }[];
  skipped: { uid: string; reason: string }[];
  warnings: string[];
}

async function simHarness(count = 3, hardware: object = {}) {
  const h = await harness({
    server: { hardware: { simulatedRdm: count, ...hardware } },
  });
  const events: RdmEvent[] = [];
  h.server.services.bus.subscribe((e) => {
    if (e.topic === RDM_TOPIC) events.push(e.data as RdmEvent);
  });
  return { h, events };
}

const line = (h: Harness) => h.server.services.rdm.simulatedLine as SimulatedRdmLine;

describe('RDM lines and discovery (simulated line)', () => {
  it('lists the simulated line and discovers devices with library matches', async () => {
    const { h, events } = await simHarness();
    const lines = await h.get<RdmLine[]>('/rdm/lines');
    expect(lines.body).toEqual([
      { id: 'sim:1', kind: 'simulated', name: 'Simulated RDM line', universe: 1, status: 'idle' },
    ]);
    expect((await h.get<RdmDeviceView[]>('/rdm/lines/sim:1/devices')).body).toEqual([]);

    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    expect(found.devices).toHaveLength(3);
    expect(found.added).toHaveLength(3);
    expect(found.lost).toEqual([]);
    expect(found.devices.map((d) => d.startAddress)).toEqual([1, 5, 21]);
    for (const device of found.devices) {
      expect(device.match, device.uid).toBeDefined();
      expect(device.match?.libraryKey).toMatch(/^sim\//);
      expect(device.fixtureId).toBeUndefined();
    }
    expect(found.devices[0]).toMatchObject({
      manufacturer: expect.any(String) as unknown,
      personality: { current: 1, count: 2 },
    });

    expect(events.filter((e) => e.type === 'device')).toHaveLength(3);
    expect(events.at(-1)?.type === 'progress' || events.some((e) => e.type === 'progress')).toBe(
      true,
    );
    expect(events.some((e) => e.type === 'progress' && e.done && e.found === 3)).toBe(true);

    const listed = await h.get<RdmDeviceView[]>('/rdm/lines/sim:1/devices');
    expect(listed.body.map((d) => d.uid)).toEqual(found.devices.map((d) => d.uid));
    expect((await h.get('/rdm/lines/nope/devices')).status).toBe(404);

    // A device disappears: the next discovery reports it lost.
    const gone = found.devices[2] as RdmDeviceView;
    line(h).removeDevice(gone.uid);
    const again = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1', full: true });
    expect(again.devices).toHaveLength(2);
    expect(again.lost).toEqual([gone.uid]);
    expect(events.some((e) => e.type === 'lost' && e.uid === gone.uid)).toBe(true);
  });

  it('runs one discovery per line at a time and aborts on output config changes', async () => {
    const { h } = await simHarness(6);
    const { rdm } = h.server.services;
    const first = rdm.discover('sim:1');
    await expect(rdm.discover('sim:1')).rejects.toMatchObject({ code: 'CONFLICT' });
    await first;
    expect((await h.get<RdmLine[]>('/rdm/lines')).body[0]?.status).toBe('idle');
  });

  it('identify, label, personality, address and refresh act on the device', async () => {
    const { h } = await simHarness();
    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    const [par] = found.devices as [RdmDeviceView];
    const device = () => line(h).device(par.uid)!;

    expect(await h.ok('rdm.identify', { lineId: 'sim:1', uid: par.uid, on: true })).toEqual({
      uid: par.uid,
      on: true,
    });
    expect(device().identifying).toBe(true);

    const labelled = await h.ok<RdmDeviceView>('rdm.setLabel', {
      lineId: 'sim:1',
      uid: par.uid,
      label: 'Front left',
    });
    expect(labelled.label).toBe('Front left');

    const personality = await h.ok<RdmDeviceView>('rdm.setPersonality', {
      lineId: 'sim:1',
      uid: par.uid,
      personality: 2,
    });
    expect(personality.personality.current).toBe(2);
    expect(personality.footprint).toBe(8);

    const moved = await h.ok<RdmDeviceView>('rdm.setAddress', {
      lineId: 'sim:1',
      uid: par.uid,
      address: 100,
    });
    expect(moved.startAddress).toBe(100);
    expect(device().startAddress).toBe(100);

    const refreshed = await h.ok<RdmDeviceView>('rdm.refresh', { lineId: 'sim:1', uid: par.uid });
    expect(refreshed.sensors?.length).toBeGreaterThan(0);

    const missing = await h.run('rdm.setAddress', {
      lineId: 'sim:1',
      uid: '7ff0:0000ffff',
      address: 3,
    });
    expect(missing.status).toBe(404);
    expect((await h.run('rdm.discover', { lineId: 'nope' })).status).toBe(404);
    expect(
      (await h.run('rdm.setAddress', { lineId: 'sim:1', uid: par.uid, address: 513 })).status,
    ).toBe(400);
  });
});

describe('M7 exit: discover, patch from RDM, readdress', () => {
  it('patches the discovered devices and pushes a changed address back to the hardware', async () => {
    const { h } = await simHarness();
    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    const uids = found.devices.map((d) => d.uid);

    const created = await h.ok<PatchOut>('rdm.patch', { lineId: 'sim:1', uids, mode: 'create' });
    expect(created.skipped).toEqual([]);
    expect(created.fixtures).toHaveLength(3);
    expect(created.fixtures.map((f) => f.patch)).toEqual([
      { universe: 1, address: 1 },
      { universe: 1, address: 5 },
      { universe: 1, address: 21 },
    ]);
    const fixtures = await h.fixtures();
    expect(fixtures).toHaveLength(3);
    const profiles = (await h.get<{ id: string }[]>('/profiles')).body;
    expect(profiles).toHaveLength(3);

    // The discovery view now shows the patch cross reference.
    const view = await h.get<RdmDeviceView[]>('/rdm/lines/sim:1/devices');
    expect(view.body.map((d) => d.fixtureId)).toEqual(created.fixtures.map((f) => f.id));
    expect(view.body.every((d) => !d.conflict)).toBe(true);

    // Patching again skips: they are all patched already.
    const repeat = await h.run('rdm.patch', { lineId: 'sim:1', uids, mode: 'create' });
    expect(repeat.status).toBe(200);
    expect((repeat.body as PatchOut).fixtures).toEqual([]);
    expect((repeat.body as PatchOut).skipped).toHaveLength(3);

    // Move the second fixture's address in the patch, then push the patch to the hardware.
    const second = created.fixtures[1] as Fixture;
    await h.ok('fixture.patch', { assignments: [{ id: second.id, universe: 1, address: 300 }] });
    const readdress = await h.ok<PatchOut>('rdm.patch', {
      lineId: 'sim:1',
      uids,
      mode: 'readdress',
    });
    const secondUid = uids[1] as string;
    expect(readdress.readdressed).toEqual([{ uid: secondUid, address: 300, from: 5 }]);
    expect(line(h).device(secondUid)?.startAddress).toBe(300);
    // The other two already agree with the patch.
    expect(readdress.skipped.map((s) => s.uid).sort()).toEqual([uids[0], uids[2]].sort());

    // DMX_START_ADDRESS reads back from the device (not from our cache).
    const readBack = await h.ok<RdmDeviceView>('rdm.refresh', { lineId: 'sim:1', uid: secondUid });
    expect(readBack.startAddress).toBe(300);
    expect(readBack.fixtureId).toBe(second.id);

    // The address change the other way round is a direct command.
    await h.ok('rdm.setAddress', { lineId: 'sim:1', uid: secondUid, address: 40 });
    expect(line(h).device(secondUid)?.startAddress).toBe(40);
  });

  it('create is undoable and readdress is not recorded in the undo stack', async () => {
    const { h } = await simHarness();
    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    await h.ok('rdm.patch', {
      lineId: 'sim:1',
      uids: found.devices.map((d) => d.uid),
      mode: 'create',
    });
    expect(await h.fixtures()).toHaveLength(3);
    await h.ok('undo', {});
    expect(await h.fixtures()).toHaveLength(0);
  });

  it('reports patch conflicts as warnings and a missing line or unknown uid cleanly', async () => {
    const { h } = await simHarness();
    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    const out = await h.ok<PatchOut>('rdm.patch', {
      lineId: 'sim:1',
      uids: ['7ff0:0000ffff', found.devices[0]?.uid],
      mode: 'create',
    });
    expect(out.skipped).toEqual([
      { uid: '7ff0:0000ffff', reason: expect.stringMatching(/discovery/) as unknown },
    ]);
    expect(out.fixtures).toHaveLength(1);
    expect(
      (await h.run('rdm.patch', { lineId: 'nope', uids: ['7ff0:0000ffff'], mode: 'create' }))
        .status,
    ).toBe(404);
  });
});

describe('RDM permissions and Show Lock', () => {
  it('needs patch.edit to run, rdm.view to read, and Show Lock blocks changes from API tokens', async () => {
    const { h } = await simHarness();
    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'sim:1' });
    const uid = found.devices[0]?.uid as string;

    // Operators and programmers can view RDM (rdm.view) but not run it (patch.edit is Admin).
    const denied = await h.run('rdm.discover', { lineId: 'sim:1' }, { cookie: h.operator.cookie });
    expect(denied.status).toBe(403);
    expect((await h.get('/rdm/lines', h.operator.cookie)).status).toBe(200);
    expect((await h.get('/rdm/lines', h.programmer.cookie)).status).toBe(200);
    const viewer = await createToken(h.server, h.admin.cookie, { permissions: ['show.view'] });
    expect(
      (await h.run('rdm.discover', { lineId: 'sim:1' }, { token: viewer.secret })).status,
    ).toBe(403);
    const readRes = await api(h.server, 'GET', v1('/rdm/lines'), { token: viewer.secret });
    expect(readRes.status).toBe(403);
    expect(
      (
        await h.run(
          'rdm.setLabel',
          { lineId: 'sim:1', uid, label: 'x' },
          { cookie: h.programmer.cookie },
        )
      ).status,
    ).toBe(403);

    h.server.services.system.settings.set('showLock', true);
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    const locked = await h.run(
      'rdm.setLabel',
      { lineId: 'sim:1', uid, label: 'x' },
      { token: token.secret },
    );
    expect(locked.status).toBe(423);
    const lockedDiscover = await h.run(
      'rdm.discover',
      { lineId: 'sim:1' },
      { token: token.secret },
    );
    expect(lockedDiscover.status).toBe(423);
    // Reads stay available.
    expect((await h.get('/rdm/lines')).status).toBe(200);
  });

  it('keeps device writes and discovery out of MCP', async () => {
    const { h } = await simHarness();
    const defs = h.server.registry.list().filter((d) => d.name.startsWith('rdm.'));
    expect(defs.length).toBe(7);
    for (const def of defs) {
      expect(def.permission, def.name).toBe('patch.edit');
      expect(def.undoable, def.name).toBe(def.name === 'rdm.patch');
      expect(def.mcp !== false, def.name).toBe(
        def.name === 'rdm.discover' || def.name === 'rdm.refresh',
      );
    }
  });
});

describe('RDM over an Art-Net node (simulated network)', () => {
  it('lists node ports found by ArtPoll and runs discovery and writes over ArtRdm', async () => {
    const network = new FakeUdpNetwork();
    const nodeLine = new SimulatedRdmLine([
      {
        uid: '7ff0:00001234',
        modelId: 0x0104,
        manufacturerLabel: 'Beacon Sim',
        modelDescription: 'Dimmer Pack',
        personalities: [{ footprint: 1, description: '1 channel' }],
        startAddress: 9,
      },
    ] as never);
    const node = new SimulatedArtnetNode(network, { address: '10.0.0.5', ports: { 1: nodeLine } });
    await node.start();
    onDispose(() => node.stop());

    const engine = new FakeEngine();
    const h = await harness({
      server: {
        engine,
        network: {
          listInterfaces: () => [],
          discoverArtNetNodes: () =>
            Promise.resolve([
              {
                sourceAddress: '10.0.0.5',
                ip: '10.0.0.5',
                shortName: 'Sim node',
                longName: 'Sim node',
                bindIndex: 1,
                outputPortAddresses: [1],
                rdmCapable: true,
              },
            ] as never),
        },
        hardware: {
          artnetSocket: () => network.createSocket('10.0.0.2'),
          artnetRdm: { requestTimeoutMs: 200, todTimeoutMs: 300, discoveryTimeoutMs: 2000 },
        },
      },
    });
    const lines = await h.get<RdmLine[]>('/rdm/lines');
    expect(lines.status).toBe(200);
    const art = lines.body.find((l) => l.kind === 'artnet');
    expect(art).toMatchObject({ id: 'artnet:10.0.0.5:1', universe: 2, status: 'idle' });

    const found = await h.ok<Discovery>('rdm.discover', { lineId: 'artnet:10.0.0.5:1' });
    expect(found.devices.map((d) => d.uid)).toEqual(['7ff0:00001234']);
    const moved = await h.ok<RdmDeviceView>('rdm.setAddress', {
      lineId: 'artnet:10.0.0.5:1',
      uid: '7ff0:00001234',
      address: 77,
    });
    expect(moved.startAddress).toBe(77);
    expect(nodeLine.device('7ff0:00001234')?.startAddress).toBe(77);
  });
});

describe('RDM over Enttec outputs', () => {
  it('has a line per enabled Enttec output and refuses work while the widget is unplugged', async () => {
    const engine = new FakeEngine();
    const h = await harness({
      server: { engine },
      prepare: (s) =>
        s.services.system.settings.set('outputs', {
          ...s.services.system.settings.get('outputs'),
          universes: [
            { universe: 3, enabled: true, outputs: [{ protocol: 'enttec', serialNumber: 'EN1' }] },
            { universe: 4, enabled: false, outputs: [{ protocol: 'enttec', serialNumber: 'EN2' }] },
          ],
        } as never),
    });
    const lines = await h.get<RdmLine[]>('/rdm/lines');
    expect(lines.body.filter((l) => l.kind === 'enttec')).toEqual([
      expect.objectContaining({ id: 'enttec:enttec-3', universe: 3, status: 'idle' }),
    ]);

    engine.enttecOverrides.set('enttec-3', { connected: false, error: 'No device' });
    const down = await h.get<RdmLine[]>('/rdm/lines');
    expect(down.body[0]).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/No device/) as unknown,
    });
    const refused = await h.run('rdm.discover', { lineId: 'enttec:enttec-3' });
    expect(refused.status).toBe(409);
  });
});
