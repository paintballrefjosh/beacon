import type { PendingConsoles, SurfaceEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeMidiDriver } from '../src/surfaces/fake-midi-driver.js';
import { pendingConsoles } from '../src/surfaces/pending-consoles.js';
import { api, disposeAll, v1 } from './helpers.js';
import { TestSocket, closeSockets } from './ws-helpers.js';
import { addApc, APC, surfaceHarness, waitUntil } from './surfaces-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

const surface = (inputName: string, outputName?: string) =>
  ({
    id: 's1',
    name: 'S',
    kind: 'midi',
    enabled: true,
    midi: { inputName, ...(outputName ? { outputName } : {}) },
  }) as never;

describe('pendingConsoles (the pure list, with the fake MIDI driver)', () => {
  it('pairs a device input and output by name into one entry, with its template', () => {
    const driver = new FakeMidiDriver([APC]);
    const list = pendingConsoles(driver.listPorts(), [], []);
    expect(list.consoles).toEqual([
      {
        id: 'apc mini mk2 control',
        name: APC,
        inputName: APC,
        outputName: APC,
        templateId: 'akai-apc-mini-mk2',
        templateName: expect.stringContaining('APC mini') as string,
        ignored: false,
      },
    ]);
  });

  it('pairs ALSA-numbered names: the same device, plugged into another port number', () => {
    const driver = new FakeMidiDriver();
    driver.plug('Some Pad MIDI 1 28:0', { output: false });
    driver.plug('Some Pad MIDI 1 28:1', { input: false });
    const [one, ...rest] = pendingConsoles(driver.listPorts(), [], []).consoles;
    expect(rest).toEqual([]);
    expect(one).toMatchObject({
      name: 'Some Pad MIDI 1',
      inputName: 'Some Pad MIDI 1 28:0',
      outputName: 'Some Pad MIDI 1 28:1',
    });
    expect(one).not.toHaveProperty('templateId');
  });

  it('leaves out a device a surface uses, even only by its input, and system ports', () => {
    const driver = new FakeMidiDriver([APC, 'Launchpad X MIDI 1', 'Midi Through Port-0']);
    const consoles = pendingConsoles(driver.listPorts(), [surface(APC)], []).consoles;
    expect(consoles.map((c) => c.name)).toEqual(['Launchpad X MIDI 1']);
    // A surface that lists the same port with a different ALSA number still claims it.
    const renumbered = new FakeMidiDriver(['Pad 28:0']);
    expect(pendingConsoles(renumbered.listPorts(), [surface('Pad 20:0')], []).consoles).toEqual([]);
  });

  it('keeps dismissed devices in the list, flagged, and lists every dismissal', () => {
    const driver = new FakeMidiDriver([APC]);
    const ignored = [
      { id: 'apc mini mk2 control', name: APC },
      { id: 'gone', name: 'Unplugged Thing' },
    ];
    const list = pendingConsoles(driver.listPorts(), [], ignored);
    expect(list.consoles[0]?.ignored).toBe(true);
    expect(list.ignored).toEqual(ignored);
  });

  it('is empty when MIDI is unavailable', () => {
    const driver = new FakeMidiDriver([APC]);
    driver.setUnavailable('no ALSA');
    expect(pendingConsoles(driver.listPorts(), [], []).consoles).toEqual([]);
  });
});

describe('pending consoles over the API and WebSocket', () => {
  it('pushes plug and unplug, and drops a device once a surface uses it', async () => {
    const h = await surfaceHarness({ devices: [] });
    const url = await h.server.listen();
    const admin = await TestSocket.connect(url, { cookie: h.admin.cookie });
    const operator = await TestSocket.connect(url, { cookie: h.operator.cookie });
    await admin.request({ id: 'a', type: 'subscribe', topics: ['surfaces'] });
    await operator.request({ id: 'o', type: 'subscribe', topics: ['surfaces'] });
    const pendingEvents = () =>
      admin.data<SurfaceEvent>('surfaces').filter((e) => e.type === 'pending');
    expect((await h.get<PendingConsoles>('/surfaces/pending')).body.consoles).toEqual([]);

    h.driver.plug(APC);
    await waitUntil(() => pendingEvents().length === 1, 'plug event');
    expect(pendingEvents()[0]).toMatchObject({
      type: 'pending',
      consoles: [{ name: APC, templateId: 'akai-apc-mini-mk2', ignored: false }],
    });
    expect((await h.get<PendingConsoles>('/surfaces/pending')).body.consoles).toHaveLength(1);

    // No event for the same state, one for the unplug.
    h.driver.plug(APC);
    h.driver.unplug(APC);
    await waitUntil(() => pendingEvents().length === 2, 'unplug event');
    expect(pendingEvents()[1]).toMatchObject({ consoles: [] });

    // Setting the device up takes it off the list.
    h.driver.plug(APC);
    await waitUntil(() => pendingEvents().length === 3, 'second plug');
    await addApc(h);
    await waitUntil(() => pendingEvents().length === 4, 'surface added');
    expect(pendingEvents()[3]).toMatchObject({ consoles: [] });

    // Only users who may configure surfaces are told.
    expect(operator.data<SurfaceEvent>('surfaces').some((e) => e.type === 'pending')).toBe(false);
  });

  it('is for people who can configure surfaces only', async () => {
    const h = await surfaceHarness();
    expect((await h.get('/surfaces/pending', h.operator.cookie)).status).toBe(403);
    const put = await api(h.server, 'PUT', v1('/surfaces/pending/ignore'), {
      cookie: h.operator.cookie,
      body: { id: 'x', name: 'X', ignored: true },
    });
    expect(put.status).toBe(403);
  });

  it('remembers a dismissal across a restart, and takes it back', async () => {
    const h = await surfaceHarness();
    const url = await h.server.listen();
    const admin = await TestSocket.connect(url, { cookie: h.admin.cookie });
    await admin.request({ id: 'a', type: 'subscribe', topics: ['surfaces'] });
    const id = 'apc mini mk2 control';
    const dismissed = await api<PendingConsoles>(h.server, 'PUT', v1('/surfaces/pending/ignore'), {
      cookie: h.admin.cookie,
      body: { id, name: APC, ignored: true },
    });
    expect(dismissed.status).toBe(200);
    expect(dismissed.body.consoles[0]?.ignored).toBe(true);
    await waitUntil(
      () =>
        admin
          .data<SurfaceEvent>('surfaces')
          .some((e) => e.type === 'pending' && e.consoles[0]?.ignored === true),
      'dismissal pushed',
    );
    // It is stored in the system settings, so it is there after a restart.
    expect(h.server.services.system.settings.get('surfaces.ignoredPorts')).toEqual([
      { id, name: APC },
    ]);
    expect(h.server.services.surfaces.pending().ignored).toEqual([{ id, name: APC }]);

    const undone = await api<PendingConsoles>(h.server, 'PUT', v1('/surfaces/pending/ignore'), {
      cookie: h.admin.cookie,
      body: { id, name: APC, ignored: false },
    });
    expect(undone.body.ignored).toEqual([]);
    expect(undone.body.consoles[0]?.ignored).toBe(false);
  });
});
